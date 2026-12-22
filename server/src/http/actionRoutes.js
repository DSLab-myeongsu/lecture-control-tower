import {
  createAuthRateLimit,
  authenticationSource,
} from "../services/authRateLimit.js";
import { applyTelemetrySummary } from "../repositories/studentTelemetry.js";
import {
  acknowledgeSession,
  bearerToken,
  matchesSecret,
  validSession,
} from "../services/studentAuth.js";
import { readBinary, readJson, sendJson, RequestBodyError } from "./json.js";
import { CHUNK_BYTES, createChunkUploads } from "./chunkUploads.js";
import { isLocalDashboardRequest } from "./localDashboard.js";
import { createActionDeduplication } from "./actionDeduplication.js";

import {
  advertiseCapture,
  captureCommand,
  editorMatches,
  pair,
  resetLiveWorkspace,
} from "../services/floating.js";
const studentActions = new Set([
  "connect",
  "companion",
  "floating/sharing",
  "floating/state",
  "floating/signal",
  "floating/question",
  "floating/cancel",
  "floating/help-image",
  "disconnect",
  "suspend",
  "heartbeat",
  "agent:result",
  "work:sync",
  "work:chunk",
  "help-request",
  "help-cancel",
  "questions/send",
  "questions/list",
  "screen-share/start",
  "screen-share/stop",
  "screen-share/dismiss",
  "screen-share/frame",
  "screen-share/signal",
]);
const dashboardActions = new Set([
  "seat-layout",
  "student-disconnect",
  "help-requests/start",
  "help-requests/requeue",
  "help-requests/complete",
  "help-requests/record",
  "questions/answer",
  "attachment",
  "screen-share/request",
  "screen-share/subscribe",
  "screen-share/signal",
  "ping",
]);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const maxRequestBytes = 64 * 1024 * 1024;
const isUuid = (value) => typeof value === "string" && uuid.test(value);

export function createActionRoutes({
  lectureSettings,
  studentAccessCode,
  revokedClients = new Set(),
  agentTools,
  onlineQuestions,
  students,
  recoverableStudents,
  releaseRecovery,
  broadcastStudents,
  handleAction,
  onDetach,
  activityLogs,
  seatLayout,
  helpRequests,
  events,
  log,
  maxConcurrentUploads = 4,
  maxConcurrentCommits = 2,
}) {
  const chunkUploads = createChunkUploads({ maxConcurrentCommits });
  const accessAttempts = createAuthRateLimit();
  const deduplication = createActionDeduplication();
  let activeLargeRequests = 0;
  let activeLayoutRequests = 0;
  const activeWorkSeats = new Set();
  const studentState = (student) => ({
    seatNumber: seatLayout.numberFor(student.seatId) ?? student.seatNumber,
    pingId: student.pendingPing,
    questionReplyCount: student.seatId.startsWith("online-")
      ? onlineQuestions.replyCount(student)
      : 0,
    agentTool: agentTools?.next(student) ?? null,
    agentToolBatch: agentTools?.nextBatch?.(student) ?? [],
    screenShareInvite: student.screenShareInvite ?? null,
    helpRequestStatus: helpRequests.activeFor(student)?.status ?? null,
    activeHelpRequestId: helpRequests.activeFor(student)?.id ?? null,
  });
  const route = async function route(request, response, mode) {
    const url = new URL(request.url, "http://localhost");
    const match = /^\/api\/(student|dashboard)\/(.+)$/.exec(url.pathname);
    if (!match) return false;
    const [, role, action] = match;
    const fail = (status, error, code) => {
      if (role === "student" && action.startsWith("work:"))
        log("warn", "work_request_rejected", {
          endpoint: action,
          statusCode: status,
          code: code ?? "WORK_REQUEST_REJECTED",
          reason: error,
        });
      if (!request.complete) response.setHeader("Connection", "close");
      sendJson(response, status, { error, ...(code ? { code } : {}) });
      return true;
    };
    if (
      role === "dashboard" &&
      action === "events" &&
      request.method === "GET"
    ) {
      const clientId = url.searchParams.get("clientId");
      if (!isUuid(clientId)) return fail(400, "Invalid client ID");
      const channel = url.searchParams.get("channel") ?? "combined";
      if (!["combined", "state", "screen"].includes(channel))
        return fail(400, "Invalid event channel");
      events.open(response, clientId, channel);
      return true;
    }
    if (request.method !== "POST") return false;
    if (!(role === "student" ? studentActions : dashboardActions).has(action))
      return role === "student" ? fail(400, "Invalid action") : false;
    if (
      role === "student" &&
      request.headers.origin &&
      !isLocalDashboardRequest(request)
    )
      return fail(403, "Student extension only", "STUDENT_ORIGIN_REJECTED");
    const token = bearerToken(request);
    const headerSeat = request.headers["x-lct-seat-id"];
    const headerClient = request.headers["x-lct-client-id"];
    const headerHost = request.headers["x-lct-host-id"];
    const headerRun = request.headers["x-lct-run-id"];
    let requestStudent;
    let editor = false;
    const authorized = (student) =>
      editor
        ? editorMatches(student, token, headerHost)
        : validSession(student, token);
    let recoveringSessionRequest = false;
    // 인증을 마치기 전에는 본문을 읽거나 업로드 슬롯을 예약하지 않는다.
    if (role === "student") {
      if (action === "connect") {
        // UTF-8 코드를 Base64로 전송하면 공백·한글·특수문자도 변경 없이 비교할 수 있다.
        // 기존 확장 프로그램의 일반 헤더도 같은 설정값으로 인증한다.
        const encodedCode = request.headers["x-lct-access-code-base64"];
        const rawCode = request.headers["x-lct-access-code"];
        let accessCode = rawCode;
        if (encodedCode !== undefined) {
          const bytes =
            typeof encodedCode === "string"
              ? Buffer.from(encodedCode, "base64")
              : null;
          accessCode =
            bytes && bytes.toString("base64") === encodedCode
              ? bytes.toString("utf8")
              : undefined;
        }
        // 현장·온라인 좌석 구분 없이 하나의 강의 공통 코드로 등록을 인증한다.
        const source = authenticationSource(request, mode === "tunnel");
        const retryAfter = accessAttempts.retryAfter(source);
        if (retryAfter) {
          response.setHeader("Retry-After", String(retryAfter));
          return fail(429, "Too many authentication attempts");
        }
        if (!matchesSecret(accessCode, studentAccessCode)) {
          accessAttempts.fail(source);
          return fail(
            401,
            "접속 코드가 올바르지 않습니다.",
            "ACCESS_CODE_INVALID",
          );
        }
      } else {
        if (typeof headerRun !== "string" || !headerRun)
          return fail(401, "Session headers required", "SESSION_AUTH_REQUIRED");
        if (headerRun !== activityLogs.run.id) {
          // Windows may reset a connection before the client can read the 409
          // when a known student is still sending a binary chunk. Discard one
          // bounded chunk without parsing or writing it to the upload store.
          const owner = students.get(headerSeat);
          const length = Number(request.headers["content-length"]);
          if (
            action === "work:chunk" &&
            length > 0 &&
            length <= CHUNK_BYTES &&
            owner &&
            owner.clientId === headerClient &&
            validSession(owner, token) &&
            (!owner.extensionHostId || owner.extensionHostId === headerHost) &&
            activeLargeRequests < maxConcurrentUploads
          ) {
            activeLargeRequests++;
            try {
              await new Promise((resolve) => {
                const finish = () => {
                  clearTimeout(timeout);
                  request.off("end", finish);
                  request.off("close", finish);
                  resolve();
                };
                const timeout = setTimeout(finish, 3000);
                request.once("end", finish);
                request.once("close", finish);
                request.resume();
              });
            } finally {
              activeLargeRequests--;
            }
          }
          return fail(
            409,
            "Server restarted; refresh session",
            "SERVER_RUN_CHANGED",
          );
        }
        if (typeof headerSeat !== "string" || !isUuid(headerClient) || !token)
          return fail(401, "Session headers required", "SESSION_AUTH_REQUIRED");
        if (revokedClients.has(headerClient))
          return fail(403, "조교가 연결을 해제했습니다.", "SESSION_REVOKED");
        requestStudent = students.get(headerSeat);
        if (!requestStudent && ["disconnect", "suspend"].includes(action)) {
          const recovery = recoverableStudents.get(headerSeat);
          if (recovery?.expiresAt > Date.now()) {
            requestStudent = recovery.student;
            recoveringSessionRequest = true;
          }
        }
        if (!requestStudent) return fail(404, "Session not found");
        if (action === "companion") {
          if (!isUuid(headerHost) || requestStudent.clientId !== headerClient)
            return fail(403, "Invalid pairing request");
          const editorToken = pair(requestStudent, token, headerHost);
          if (!editorToken)
            return fail(
              403,
              "연결 정보가 만료되었거나 이미 연결된 좌석이에요.",
              "SESSION_AUTH_FAILED",
            );
          broadcastStudents();
          sendJson(response, 200, {
            sessionToken: editorToken,
            floatingShare: requestStudent.floatingShare,
            floatingAi: requestStudent.floatingAi,
            seatNumber: requestStudent.seatNumber,
            lectureId: activityLogs.run.lectureId,
            layoutGeneration: seatLayout.snapshot().generation,
            ...lectureSettings?.get(),
          });
          return true;
        }
        editor =
          requestStudent.clientId === headerClient &&
          editorMatches(requestStudent, token, headerHost);
        if (
          action.startsWith("floating/") &&
          (editor || !requestStudent.floating)
        )
          return fail(403, "플로팅 연결이 필요해요.");
        if (
          requestStudent.clientId !== headerClient ||
          !authorized(requestStudent)
        )
          return fail(
            403,
            "Invalid session credentials",
            "SESSION_AUTH_FAILED",
          );
        if (
          !editor &&
          requestStudent.extensionHostId &&
          requestStudent.extensionHostId !== headerHost
        )
          return fail(
            409,
            "다른 VS Code 창이 이 좌석을 사용 중입니다.",
            "HOST_ALREADY_ACTIVE",
          );
      }
    }
    const withImage = [
      "help-request",
      "floating/question",
      "floating/help-image",
    ].includes(action);
    const large =
      (withImage &&
        Number(request.headers["content-length"] ?? Infinity) > 16384) ||
      ["work:sync", "work:chunk"].includes(action);
    const layoutRequest = action === "seat-layout";
    const workRequest =
      role === "student" && ["work:sync", "work:chunk"].includes(action);
    if (workRequest && activeWorkSeats.has(headerSeat)) {
      response.setHeader("Retry-After", "2");
      return fail(429, "Seat upload already in progress", "SEAT_UPLOAD_LIMIT");
    }
    if (large && activeLargeRequests >= maxConcurrentUploads) {
      response.setHeader("Retry-After", "2");
      return fail(429, "Upload capacity busy");
    }
    // 좌석 편집은 학생 데이터 업로드와 독립적인 두 개의 처리 슬롯을 사용한다.
    if (layoutRequest && activeLayoutRequests >= 2)
      return fail(429, "Seat layout capacity busy");
    if (layoutRequest) activeLayoutRequests++;
    if (large) activeLargeRequests++;
    const lockedSeat = workRequest ? headerSeat : null;
    if (lockedSeat) activeWorkSeats.add(lockedSeat);
    // 느린 요청이 연결 또는 업로드 슬롯을 장시간 점유하지 않도록 본문 수신 시간을 제한한다.
    const bodyDeadline = setTimeout(
      () => {
        if (!request.complete) request.destroy();
      },
      large || layoutRequest ? 60_000 : 15_000,
    );
    bodyDeadline.unref();
    try {
      const binary =
        action === "work:chunk" &&
        request.headers["content-type"]?.split(";")[0].trim().toLowerCase() ===
          "application/octet-stream";
      let packet;
      if (binary) {
        const id = request.headers["x-lct-action-id"];
        const uploadId = request.headers["x-lct-upload-id"];
        const offset = request.headers["x-lct-offset"];
        const totalBytes = request.headers["x-lct-total-bytes"];
        if (
          !isUuid(id) ||
          !isUuid(uploadId) ||
          typeof offset !== "string" ||
          !/^\d+$/.test(offset) ||
          typeof totalBytes !== "string" ||
          !/^\d+$/.test(totalBytes)
        )
          return fail(400, "Invalid chunk headers");
        packet = {
          id,
          runId: headerRun,
          clientId: headerClient,
          body: {
            seatId: headerSeat,
            clientId: headerClient,
            uploadId,
            offset: Number(offset),
            totalBytes: Number(totalBytes),
            data: await readBinary(request, CHUNK_BYTES),
          },
        };
      } else {
        packet = await readJson(
          request,
          action === "work:chunk"
            ? 6 * 1024 * 1024
            : withImage
              ? 3 * 1024 * 1024 + 16384
              : large
                ? maxRequestBytes
                : layoutRequest
                  ? 2 * 1024 * 1024
                  : action === "screen-share/frame"
                    ? 1210000
                    : action === "screen-share/signal"
                      ? 131072
                      : action === "agent:result"
                        ? 262144
                        : 16384,
          {
            spool:
              (large && !withImage && action !== "work:chunk") || layoutRequest,
          },
        );
      }
      clearTimeout(bodyDeadline);
      const { id, runId, body, clientId } = packet;
      const invalidField = !isUuid(id)
        ? "id"
        : !isUuid(clientId)
          ? "clientId"
          : !body || typeof body !== "object" || Array.isArray(body)
            ? "body"
            : null;
      if (invalidField) {
        log("warn", "http_action_failed", {
          endpoint: action,
          code: "INVALID_REQUEST_ENVELOPE",
          stage: "validate_envelope",
          detail: invalidField,
        });
        return fail(
          400,
          `Invalid request field: ${invalidField}`,
          "INVALID_REQUEST_ENVELOPE",
        );
      }
      if (
        role === "student" &&
        action !== "connect" &&
        (body.seatId !== headerSeat ||
          clientId !== headerClient ||
          runId !== headerRun)
      )
        return fail(400, "Session headers do not match request envelope");
      if (role === "dashboard" && action === "seat-layout") {
        if (
          runId !== activityLogs.run.id ||
          (body.runId !== undefined && body.runId !== runId)
        )
          return fail(
            409,
            "최신 서버 실행 ID가 필요합니다.",
            "SERVER_RUN_CHANGED",
          );
        body.runId = runId;
      }
      if (runId && action !== "connect" && runId !== activityLogs.run.id)
        return fail(409, "Server restarted; refresh session");
      if (role === "student") {
        if (body.clientId !== clientId) return fail(403, "Invalid session");
        if (action === "connect") {
          // 요청 본문과 외부 실행 ID 모두 검증한다.
          if (
            runId !== undefined &&
            body.runId !== undefined &&
            runId !== body.runId
          )
            return fail(400, "Session run IDs do not match");
          body.runId ??= runId;
          const existing = [
            ...students.values(),
            ...[...recoverableStudents.values()]
              .filter((entry) => entry.expiresAt > Date.now())
              .map((entry) => entry.student),
          ].find((student) => student.clientId === clientId);
          if (existing) {
            if (
              (body.seatId && body.seatId !== existing.seatId) ||
              (!body.seatId &&
                body.seatNumber !== undefined &&
                seatLayout.seatIdFor(
                  body.seatNumber,
                  body.attendanceMode === "online" ? "online" : "onsite",
                ) !== existing.seatId)
            ) {
              return fail(409, "Disconnect before changing seat");
            }
            body.seatId = existing.seatId;
          }
        } else {
          // 본문 수신 중 세션이 만료되거나 교체되었는지 재확인한다.
          if (recoveringSessionRequest) {
            if (
              students.has(body.seatId) ||
              recoverableStudents.get(body.seatId)?.student !==
                requestStudent ||
              !validSession(requestStudent, token)
            )
              return fail(404, "Session changed");
            // 이미 예약 상태라면 suspend는 예약 시간을 늘리지 않고 성공으로 응답한다.
            if (action === "disconnect") {
              releaseRecovery(body.seatId, requestStudent, "연결 해제 요청", {
                explicit: true,
              });
              await chunkUploads.discardSeat(body.seatId).catch(() => {});
            }
            sendJson(response, 200, { ok: true });
            return true;
          }
          const student = students.get(body.seatId);
          if (!student || student !== requestStudent || !authorized(student))
            return fail(404, "Session changed");
          if (editor && ["disconnect", "suspend"].includes(action)) {
            onDetach(student);
            sendJson(response, 200, { ok: true });
            return true;
          }
          acknowledgeSession(student);
          if (workRequest) body.uploadSessionId = student.telemetrySessionId;
          if (!editor) student.lastSeen = Date.now();
          if (action === "agent:result") {
            if (
              runId !== activityLogs.run.id ||
              (!student.aiAllowed &&
                !agentTools?.allowsDashboardResult(student, body.toolId)) ||
              !isUuid(body.toolId)
            )
              return fail(403, "Tool result not authorized");
            // 현재 세션 및 대기 중인 도구 작업에만 응답을 연결한다.
            if (
              !body.result ||
              typeof body.result !== "object" ||
              typeof body.result.ok !== "boolean"
            )
              return fail(400, "Invalid tool result");
            const accepted =
              agentTools?.submit(student, body.toolId, body.result) === true;
            sendJson(response, 200, { ok: accepted, accepted });
            return true;
          }
          if (action === "floating/sharing") {
            if (typeof body.share !== "boolean" || typeof body.ai !== "boolean")
              return fail(400, "Invalid sharing choice");
            student.floatingShare = body.share;
            student.floatingAi = body.share && body.ai;
            onDetach(student);
            sendJson(response, 200, { ok: true });
            return true;
          }
          if (action === "heartbeat") {
            // 대용량 작업 전송 실패와 제어 메시지 확인을 분리한다.
            if (
              student.pendingPing &&
              body.acknowledgedPing === student.pendingPing
            ) {
              student.pendingPing = null;
              student.lastPingAt = new Date().toISOString();
              broadcastStudents();
            }

            const workspaceClosed =
              editor &&
              student.workSharingAllowed === true &&
              body.workSharingAllowed === false;
            const sharingChanged =
              editor &&
              typeof body.workSharingAllowed === "boolean" &&
              student.workSharingAllowed !== body.workSharingAllowed;
            if (typeof body.workSharingAllowed === "boolean")
              student.workSharingAllowed = body.workSharingAllowed;
            if (workspaceClosed) resetLiveWorkspace(student);
            if (editor) advertiseCapture(student, body.helpCaptureReady);
            const telemetry =
              body.telemetry === undefined ||
              (editor && !student.workSharingAllowed)
                ? null
                : applyTelemetrySummary(student, body.telemetry);
            if (sharingChanged || telemetry?.changed) {
              broadcastStudents();
              events.emit("work:changed", { seatId: student.seatId });
            }
            sendJson(response, 200, {
              ok: true,
              ...studentState(student),
              ...(editor
                ? {
                    helpCaptureId: captureCommand(
                      student,
                      helpRequests.activeFor(student),
                    ),
                  }
                : {}),
              ...lectureSettings?.get(),
              ...(telemetry ? { telemetryAccepted: telemetry.accepted } : {}),
            });
            return true;
          }
        }
      }
      if (action === "work:chunk") {
        const result = await chunkUploads.chunk(body);
        if (result.status >= 400)
          log("warn", "work_request_rejected", {
            endpoint: action,
            statusCode: result.status,
            code: result.data.code ?? "WORK_CHUNK_REJECTED",
            reason: result.data.error,
          });
        if (result.status === 429) response.setHeader("Retry-After", "2");
        sendJson(response, result.status, result.data);
        return true;
      }
      if (action === "screen-share/subscribe") {
        if (body.seatId !== null && typeof body.seatId !== "string")
          return fail(400, "Invalid seat");
        if (!events.subscribe(clientId, body.seatId))
          return fail(409, "Dashboard event stream not connected");
        sendJson(response, 200, { ok: true });
        return true;
      }
      if (action === "screen-share/frame") {
        if (
          typeof body.frame !== "string" ||
          body.frame.length > 1200004 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(body.frame)
        )
          return fail(400, "Invalid frame");
        body.frame = Buffer.from(body.frame, "base64");
      }
      // 동일 요청 ID의 재시도는 기존 처리 결과를 반환해 중복 기록을 방지한다.
      // 시그널링 조회는 최신 상태가 필요하고 연결 ID 기반 갱신은 멱등적이다.
      const signalCacheNeeded =
        action !== "screen-share/signal" ||
        (role === "dashboard" && body.offer && !body.connectionId);
      const cacheable =
        signalCacheNeeded &&
        ![
          "connect",
          "disconnect",
          "suspend",
          "screen-share/frame",
          "questions/list",
          "floating/state",
          "attachment",
        ].includes(action);
      const key = `${role}:${clientId}:${requestStudent?.telemetrySessionId ?? ""}:${action}:${id}`;
      const performAction = () => {
        if (
          requestStudent?.floating &&
          requestStudent.floatingShare !== undefined &&
          (action.startsWith("work:") || action === "agent:result") &&
          (!editor ||
            !requestStudent.floatingShare ||
            (body.aiAnalysisAllowed && !requestStudent.floatingAi))
        )
          return { status: 403, data: { error: "공유 권한을 확인해 주세요." } };
        if (
          requestStudent &&
          (students.get(body.seatId) !== requestStudent ||
            !authorized(requestStudent))
        )
          return { status: 404, data: { error: "Session changed" } };
        if (role === "dashboard" && action === "screen-share/signal")
          body.viewerId = clientId;
        const invoke = (
          requestBody,
          normalized = false,
          normalizedPath = null,
        ) =>
          handleAction({
            role,
            action,
            body: requestBody,
            editor,
            connectId: id,
            token,
            authorized,
            normalizedWork: normalized,
            normalizedPath,
            secureStudent:
              mode === "tunnel" ||
              request.socket.encrypted === true ||
              isLocalDashboardRequest(request),
          });
        return action === "work:sync" && body.uploadId
          ? chunkUploads.commit(body, (snapshot, normalizedPath) =>
              students.get(body.seatId) === requestStudent &&
              authorized(requestStudent)
                ? invoke(
                    { ...body, workSnapshots: [snapshot] },
                    true,
                    normalizedPath,
                  )
                : { status: 404, data: { error: "Session changed" } },
            )
          : invoke(body);
      };
      const result = await (cacheable
        ? deduplication.execute(key, performAction)
        : performAction());
      if (
        role === "student" &&
        result.status === 200 &&
        ["connect", "disconnect"].includes(action)
      ) {
        const seatId = result.data.seatId ?? body.seatId;
        await chunkUploads
          .discardSeat(seatId, students.get(seatId)?.telemetrySessionId ?? null)
          .catch((error) =>
            log("warn", "upload_cleanup_failed", {
              code: error.code ?? "UPLOAD_CLEANUP_FAILED",
            }),
          );
      }
      if (
        role === "dashboard" &&
        action === "student-disconnect" &&
        result.status === 200
      ) {
        await chunkUploads
          .discardSeat(
            body.seatId,
            students.get(body.seatId)?.telemetrySessionId ?? null,
          )
          .catch(() => {});
      }
      if (role === "student" && action === "work:sync" && result.status >= 400)
        log("warn", "work_request_rejected", {
          endpoint: action,
          statusCode: result.status,
          code: result.data.code ?? "WORK_SYNC_REJECTED",
          reason: result.data.error,
        });
      if (result.status === 429) response.setHeader("Retry-After", "2");
      sendJson(
        response,
        result.status,
        role === "student" && action === "connect" && result.status === 200
          ? { ...result.data, ...lectureSettings?.get() }
          : result.data,
      );
      return true;
    } catch (error) {
      const clientError = error instanceof RequestBodyError;
      const status = clientError ? error.status : 500;
      const code = clientError ? error.code : "UPLOAD_PROCESSING_FAILED";
      log(clientError ? "warn" : "error", "http_action_failed", {
        endpoint: action,
        code: error.code ?? code,
        stage: error.stage ?? "handle_action",
        errorType: error.name,
        statusCode: status,
      });
      if (response.destroyed || response.headersSent) return true;
      if (!request.complete) response.setHeader("Connection", "close");
      return fail(
        status,
        clientError ? error.message : "Upload processing failed",
        code,
      );
    } finally {
      clearTimeout(bodyDeadline);
      if (lockedSeat) activeWorkSeats.delete(lockedSeat);
      if (large) activeLargeRequests--;
      if (layoutRequest) activeLayoutRequests--;
    }
  };
  route.close = () => chunkUploads.close();
  return route;
}
