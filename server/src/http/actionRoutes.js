import {
  chromeActions,
  issueChromeTicket,
  consumeChromeTicket,
  chromeMatches,
  detachChrome,
} from "../services/chromeSession.js";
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
import { createRequestSlotLimiter } from "./concurrencyLimit.js";

import {
  advertiseCapture,
  ticketFor,
  pair as pairEditor,
  resumeEditor,
  editorResumeConflict,
  editorBound,
  editorReconnectPending,
  captureCommand,
  editorMatches,
  resetLiveWorkspace,
} from "../services/editorSession.js";
const studentActions = new Set([
  "connect",
  "chrome/cancel-registration",
  "chrome/ticket",
  "chrome/pair",
  "chrome/editor-ticket",
  "chrome/editor-revoke",
  "editor/pair",
  "editor/resume",
  "chrome/state",
  "chrome/screen-share/request",
  "chrome/screen-share/dismiss",
  "chrome/screen-share/start",
  "chrome/screen-share/signal",
  "chrome/screen-share/frame",
  "chrome/screen-share/stop",
  "chrome/screen-share/cancel",
  "chrome/signal",
  "chrome/disconnect",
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
  "help-requests/label",
  "questions/answer",
  "questions/tags",
  "questions/present",
  "attachment",
  "screen-share/request",
  "screen-share/signal",
  "ping",
]);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const maxRequestBytes = 64 * 1024 * 1024;
const LECTURE_SIGNAL_DURATION_MS = 20_000;
const isUuid = (value) => typeof value === "string" && uuid.test(value);

export function createActionRoutes({
  lectureSettings,
  developmentMode = false,
  surveyPath,
  postSurveyPath,
  studentAccessCode,
  revokedClients = new Set(),
  agentTools,
  onlineQuestions,
  students,
  recoverableStudents,
  releaseRecovery,
  broadcastStudents,
  broadcastInstructorSignals,
  wakeStudent,
  handleAction,
  onDetach,
  activityLogs,
  seatLayout,
  helpRequests,
  events,
  log,
  maxConcurrentUploads = 16,
  maxConcurrentCommits = 4,
  uploadProcessor,
}) {
  const chunkUploads = createChunkUploads({
    maxConcurrentCommits,
    uploadProcessor,
  });
  const accessAttempts = createAuthRateLimit({ maxFailures: 100 });
  const clientAccessAttempts = createAuthRateLimit({ maxFailures: 5 });
  const legacyAccessAttempts = createAuthRateLimit();
  const deduplication = createActionDeduplication();
  const largeUploadSlots = createRequestSlotLimiter({
    maxActive: maxConcurrentUploads,
    maxQueued: 256,
    queueTimeoutMs: 2000,
  });
  const commitSlots = createRequestSlotLimiter({
    maxActive: maxConcurrentCommits,
    maxQueued: 256,
    queueTimeoutMs: 2000,
  });
  let activeLargeRequests = 0;
  let activeLayoutRequests = 0;
  const activeWorkSeats = new Set();
  const lectureSignalTimers = new Map();
  const studentState = (student) => {
    const activeHelp = helpRequests.activeFor(student);
    return {
      seatNumber: seatLayout.numberFor(student.seatId) ?? student.seatNumber,
      pingId: student.pendingPing,
      questionReplyCount: onlineQuestions.replyCount(student),
      agentTool: agentTools?.next(student) ?? null,
      agentToolBatch: agentTools?.nextBatch?.(student) ?? [],
      screenShareInvite: student.chromeOwner
        ? null
        : (student.screenShareInvite ?? null),
      helpRequestStatus: activeHelp?.status ?? null,
      activeHelpRequestId: activeHelp?.id ?? null,
    };
  };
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
    if (request.method !== "POST") return false;
    if (!(role === "student" ? studentActions : dashboardActions).has(action))
      return role === "student" ? fail(400, "Invalid action") : false;
    const registrationAction = [
      "connect",
      "chrome/cancel-registration",
    ].includes(action);
    const chromeOrigin = /^chrome-extension:\/\/[a-p]{32}$/.test(
      request.headers.origin ?? "",
    );
    if (
      role === "student" &&
      request.headers.origin &&
      !isLocalDashboardRequest(request) &&
      !(
        chromeOrigin &&
        (chromeActions.has(action) ||
          registrationAction ||
          ["chrome/pair", "disconnect"].includes(action))
      )
    )
      return fail(403, "Student extension only", "STUDENT_ORIGIN_REJECTED");
    const token = bearerToken(request);
    const headerSeat = request.headers["x-lct-seat-id"];
    const headerClient = request.headers["x-lct-client-id"];
    const headerHost = request.headers["x-lct-host-id"];
    const headerRun = request.headers["x-lct-run-id"];
    let requestStudent;
    let editor = false;
    let chrome = false;
    const authorized = (student) =>
      chrome
        ? chromeMatches(student, token)
        : editor
          ? editorMatches(student, token, headerHost)
          : validSession(student, token);
    // 인증을 마치기 전에는 본문을 읽거나 업로드 슬롯을 예약하지 않는다.
    if (role === "student") {
      if (registrationAction) {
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
        // 기기 식별자는 보조 제한용이며 변경 가능한 값이므로 IP 제한도 유지한다.
        const registrationDevice =
          request.headers["x-lct-registration-device-id"];
        const clientSource = isUuid(registrationDevice)
          ? JSON.stringify([source, registrationDevice.toLowerCase()])
          : null;
        const clientLimiter = clientSource
          ? clientAccessAttempts
          : legacyAccessAttempts;
        const retryAfter = Math.max(
          accessAttempts.retryAfter(source),
          clientLimiter.retryAfter(clientSource ?? source),
        );
        if (retryAfter) {
          response.setHeader("Retry-After", String(retryAfter));
          return fail(
            429,
            `접속 시도가 너무 많습니다. ${retryAfter}초 후 다시 시도하세요.`,
            "ACCESS_RATE_LIMIT",
          );
        }
        if (!matchesSecret(accessCode, studentAccessCode)) {
          accessAttempts.fail(source);
          clientLimiter.fail(clientSource ?? source);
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
          // Windows에서 409 응답 전 연결이 끊기지 않도록 제한된 청크만 읽어 폐기한다.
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
        if (!requestStudent) {
          const recovery = recoverableStudents.get(headerSeat);
          if (
            recovery?.expiresAt > Date.now() &&
            (["disconnect", "suspend"].includes(action) ||
              (action === "chrome/state" && recovery.student.chromeOwner))
          ) {
            requestStudent = recovery.student;
          }
        }
        if (!requestStudent)
          return fail(404, "Session not found", "SESSION_NOT_FOUND");
        if (action === "chrome/pair") {
          if (requestStudent.clientId !== headerClient)
            return fail(403, "Invalid pairing request");
          const browserToken = consumeChromeTicket(requestStudent, token);
          if (!browserToken)
            return fail(403, "연동 코드가 만료되었거나 이미 사용되었습니다.");
          sendJson(response, 200, {
            sessionToken: browserToken,
            seatNumber: requestStudent.seatNumber,
          });
          return true;
        }
        if (action === "editor/pair") {
          if (
            chromeOrigin ||
            !requestStudent.chromeOwner ||
            requestStudent.floatingShare !== true ||
            requestStudent.clientId !== headerClient ||
            !isUuid(headerHost)
          )
            return fail(403, "VS Code 연동 권한이 없습니다.");
          const editorToken = pairEditor(requestStudent, token, headerHost);
          if (!editorToken)
            return fail(403, "연동 코드가 만료되었거나 이미 사용되었습니다.");
          // 새 편집기 세대가 시작되면 좌석 상세의 실습 자료도 함께 갱신한다.
          events.emit("work:changed", { seatId: requestStudent.seatId });
          broadcastStudents();
          wakeStudent?.(requestStudent);
          sendJson(response, 200, {
            sessionToken: editorToken,
            seatNumber: requestStudent.seatNumber,
            workSharingAllowed: true,
            aiAnalysisAllowed: requestStudent.floatingAi === true,
            layoutGeneration: seatLayout.snapshot().generation,
          });
          return true;
        }
        if (action === "editor/resume") {
          if (
            chromeOrigin ||
            !requestStudent.chromeOwner ||
            requestStudent.floatingShare !== true ||
            requestStudent.clientId !== headerClient ||
            !isUuid(headerHost)
          )
            return fail(
              403,
              "편집기 세션이 만료되었습니다.",
              "SESSION_AUTH_FAILED",
            );
          if (editorResumeConflict(requestStudent, token, headerHost))
            return fail(
              409,
              "다른 실습 창이 연결되어 있습니다.",
              "HOST_ALREADY_ACTIVE",
            );
          if (!resumeEditor(requestStudent, token, headerHost))
            return fail(
              403,
              "편집기 세션이 만료되었습니다.",
              "SESSION_AUTH_FAILED",
            );
          agentTools?.cancel(requestStudent);
          events.emit("work:changed", { seatId: requestStudent.seatId });
          broadcastStudents();
          wakeStudent?.(requestStudent);
          sendJson(response, 200, {
            sessionToken: token,
            seatNumber: requestStudent.seatNumber,
            workSharingAllowed: true,
            aiAnalysisAllowed: requestStudent.floatingAi === true,
            layoutGeneration: seatLayout.snapshot().generation,
          });
          return true;
        }
        editor =
          requestStudent.clientId === headerClient &&
          editorMatches(requestStudent, token, headerHost);
        chrome =
          requestStudent.clientId === headerClient &&
          chromeMatches(requestStudent, token);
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
          (chrome || (requestStudent.chromeOwner && !editor)) &&
          !chromeActions.has(action) &&
          !(requestStudent.chromeOwner && action === "disconnect")
        )
          return fail(403, "Chrome session action not permitted");
        if (chromeOrigin && !chrome && !requestStudent.chromeOwner)
          return fail(403, "Chrome pairing required");
        if (
          editor &&
          (chromeOrigin ||
            chromeActions.has(action) ||
            action === "chrome/ticket")
        )
          return fail(403, "Editor session action not permitted");
        if (
          !editor &&
          !chrome &&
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
    const withImage = ["help-request", "questions/send"].includes(action);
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
    // 좌석 편집은 학생 데이터 업로드와 독립적인 두 개의 처리 슬롯을 사용한다.
    if (layoutRequest && activeLayoutRequests >= 2)
      return fail(429, "Seat layout capacity busy");
    const lockedSeat = workRequest ? headerSeat : null;
    if (lockedSeat) activeWorkSeats.add(lockedSeat);
    let largeSlotAcquired = false;
    if (large) {
      if (!(await largeUploadSlots.acquire(response))) {
        if (lockedSeat) activeWorkSeats.delete(lockedSeat);
        if (!response.destroyed && !response.headersSent) {
          response.setHeader("Retry-After", "2");
          return fail(429, "Upload capacity busy");
        }
        return true;
      }
      largeSlotAcquired = true;
      activeLargeRequests++;
    }
    if (layoutRequest) activeLayoutRequests++;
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
                  : action.endsWith("screen-share/frame")
                    ? 1210000
                    : action.endsWith("screen-share/signal")
                      ? 131072
                      : action === "agent:result"
                        ? 262144
                        : 16384,
          {
            uploadProcessor,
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
        !registrationAction &&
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
      if (runId && !registrationAction && runId !== activityLogs.run.id)
        return fail(409, "Server restarted; refresh session");
      if (role === "student") {
        if (body.clientId !== clientId) return fail(403, "Invalid session");
        if (
          registrationAction &&
          request.headers["x-lct-registration-device-id"] !== undefined &&
          request.headers["x-lct-registration-device-id"] !==
            (body.deviceId ?? clientId)
        )
          return fail(400, "Registration device ID mismatch");
        if (action === "chrome/cancel-registration") {
          const result = await handleAction({
            role,
            action,
            body,
            connectId: id,
          });
          sendJson(response, result.status, result.data);
          return true;
        }
        if (action === "connect") {
          // 요청 본문과 외부 실행 ID 모두 검증한다.
          if (
            runId !== undefined &&
            body.runId !== undefined &&
            runId !== body.runId
          )
            return fail(400, "Session run IDs do not match");
          body.runId ??= runId;
          if (chromeOrigin && body.chromeOwner !== true)
            return fail(403, "Chrome registration required");
          if (body.floating === true)
            return fail(400, "Desktop client unsupported");
          if (body.chromeOwner === true) {
            if (
              ["workSharingAllowed", "aiAnalysisAllowed"].some(
                (key) =>
                  body[key] !== undefined && typeof body[key] !== "boolean",
              )
            )
              return fail(400, "Invalid consent");
            body.floating = false;
            body.extensionHostId = null;
          }
          let existing = null;
          for (const student of students.values()) {
            if (student.clientId === clientId) {
              existing = student;
              break;
            }
          }
          if (!existing) {
            const now = Date.now();
            for (const entry of recoverableStudents.values()) {
              if (
                entry.expiresAt > now &&
                entry.student.clientId === clientId
              ) {
                existing = entry.student;
                break;
              }
            }
          }
          if (existing) {
            if (
              (body.seatId && body.seatId !== existing.seatId) ||
              (!body.seatId &&
                body.seatNumber !== undefined &&
                (body.attendanceMode === "online"
                  ? seatLayout.onlineSeatFor(body.seatNumber, body.deviceId)
                  : seatLayout.seatIdFor(body.seatNumber)) !== existing.seatId)
            ) {
              return fail(409, "Disconnect before changing seat");
            }
            body.seatId = existing.seatId;
          }
        } else {
          // 본문 수신 중 활성·예약 상태가 바뀌어도 동일 세션이면 현재 상태를 기준으로 처리한다.
          const activeStudent = students.get(body.seatId);
          if (activeStudent !== requestStudent) {
            const recovery = recoverableStudents.get(body.seatId);
            if (
              activeStudent ||
              recovery?.student !== requestStudent ||
              recovery.expiresAt <= Date.now() ||
              revokedClients.has(clientId) ||
              !validSession(requestStudent, token) ||
              !(
                ["disconnect", "suspend"].includes(action) ||
                (action === "chrome/state" && requestStudent.chromeOwner)
              )
            )
              return fail(404, "Session changed", "SESSION_CHANGED");
            if (action === "chrome/state") {
              // 동일 실행의 예약된 Chrome 세션만 기존 토큰으로 복구한다.
              const result = await handleAction({
                role: "student",
                action: "connect",
                body: {
                  seatId: requestStudent.seatId,
                  clientId,
                  deviceId: requestStudent.deviceId,
                  runId,
                  chromeOwner: true,
                },
                token,
                connectId: id,
                recoveringStudent: requestStudent,
                secureStudent:
                  mode === "tunnel" ||
                  request.socket.encrypted === true ||
                  isLocalDashboardRequest(request) ||
                  (mode === "main" && chromeOrigin),
              });
              if (result.status !== 200) {
                sendJson(response, result.status, result.data);
                return true;
              }
            } else {
              // suspend는 이미 예약된 좌석의 유예 시간을 늘리지 않는다.
              if (action === "disconnect") {
                releaseRecovery(body.seatId, requestStudent, "연결 해제 요청", {
                  explicit: true,
                });
                await chunkUploads.discardSeat(body.seatId).catch(() => {});
              }
              sendJson(response, 200, { ok: true });
              return true;
            }
          }
          const student = students.get(body.seatId);
          if (!student || student !== requestStudent || !authorized(student))
            return fail(404, "Session changed", "SESSION_CHANGED");
          if (action === "chrome/editor-revoke") {
            if (!student.chromeOwner || editor || !validSession(student, token))
              return fail(403, "Chrome registration required");
            student.floatingShare = false;
            student.floatingAi = false;
            onDetach(student);
            sendJson(response, 200, { ok: true });
            return true;
          }
          if (action === "chrome/editor-ticket") {
            if (!student.chromeOwner || editor || !validSession(student, token))
              return fail(403, "Chrome registration required");
            // 연동 요청에서 명시적으로 동의한 경우에만 공유 권한을 부여한다.
            if (
              body.workSharingAllowed !== true ||
              typeof body.aiAnalysisAllowed !== "boolean"
            )
              return fail(403, "Explicit editor consent required");
            if (editorReconnectPending(student))
              return fail(409, "Editor reconnect pending");
            if (editorBound(student)) {
              if (
                student.floatingAi === true ||
                body.aiAnalysisAllowed !== true
              )
                return fail(409, "Editor already connected");
              // 기존 편집기 권한을 종료하고 새 동의로 다시 연동한다.
              onDetach(student);
            }
            student.floating = true;
            student.floatingShare = true;
            student.floatingAi = body.aiAnalysisAllowed;
            const ticket = ticketFor(student);
            if (!ticket)
              return fail(
                403,
                "실습 정보 공유 동의 또는 VS Code 연결 상태를 확인하세요.",
              );
            sendJson(response, 200, {
              ticket: ticket.value,
              expiresAt: ticket.expires,
            });
            return true;
          }
          if (action === "chrome/ticket") {
            sendJson(response, 200, { ticket: issueChromeTicket(student) });
            return true;
          }
          if (action === "chrome/disconnect") {
            if (!chrome) return fail(403, "Chrome pairing required");
            detachChrome(student);
            sendJson(response, 200, { ok: true });
            return true;
          }
          if (action === "chrome/signal") {
            if (!chrome && !student.chromeOwner)
              return fail(403, "Chrome pairing required");
            if (![null, "green", "yellow", "red"].includes(body.signal))
              return fail(400, "Invalid lecture signal");
            clearTimeout(lectureSignalTimers.get(student));
            lectureSignalTimers.delete(student);
            student.signal = body.signal;
            if (student.signal !== null) {
              const timer = setTimeout(() => {
                lectureSignalTimers.delete(student);
                student.signal = null;
                // 같은 좌석에 새 수강생이 접속했다면 이전 신호만 정리한다.
                if (students.get(student.seatId) !== student) return;
                broadcastInstructorSignals();
                wakeStudent?.(student);
              }, LECTURE_SIGNAL_DURATION_MS);
              timer.unref();
              lectureSignalTimers.set(student, timer);
            }
            broadcastInstructorSignals();
            sendJson(response, 200, { ok: true });
            return true;
          }
          if (action === "chrome/state") {
            if (!chrome && !student.chromeOwner)
              return fail(403, "Chrome pairing required");
            const validSubmissionId = (value) =>
              typeof value === "string" && /^[A-Za-z0-9_-]{32}$/.test(value);
            if (
              validSubmissionId(body.surveySubmissionId) ||
              validSubmissionId(body.postSurveySubmissionId)
            ) {
              student.surveySubmissions = {
                ...student.surveySubmissions,
                ...(validSubmissionId(body.surveySubmissionId)
                  ? { survey: body.surveySubmissionId }
                  : {}),
                ...(validSubmissionId(body.postSurveySubmissionId)
                  ? { evaluation: body.postSurveySubmissionId }
                  : {}),
              };
            }
            if (student.chromeOwner) {
              student.lastSeen = Date.now();
              acknowledgeSession(student);
              if (student.pendingPing) {
                student.pendingPing = null;
                student.lastPingAt = new Date().toISOString();
                broadcastStudents();
              }
            }
            const active = helpRequests.activeFor(student);
            sendJson(response, 200, {
              seatNumber:
                seatLayout.numberFor(student.seatId) ?? student.seatNumber,
              helpRequestStatus: active?.status ?? null,
              activeHelpRequestId: active?.id ?? null,
              editorLinkAvailable: student.chromeOwner === true,
              editorConnected: editorBound(student),
              editorReconnectPending: editorReconnectPending(student),
              editorPreviouslyConnected:
                student.editorPreviouslyConnected === true,
              signal: student.signal ?? null,
              screenShareRequestState:
                student.screenShare?.channel === "chrome"
                  ? "active"
                  : (student.screenShareRequestState ?? null),
              screenShareId:
                student.screenShare?.channel === "chrome"
                  ? student.screenShare.id
                  : null,
              screenShareInvite: student.chromeOwner
                ? (student.screenShareInvite ??
                  student.acceptedScreenShareInvite ??
                  null)
                : null,
              questionReplyCount: onlineQuestions.replyCount(student),
            });
            return true;
          }
          if (editor && ["disconnect", "suspend"].includes(action)) {
            const workspaceTransition =
              action === "suspend" && body.preserveSession === true;
            onDetach(student, {
              preserveSession: workspaceTransition,
              workspaceTransition,
            });
            sendJson(response, 200, { ok: true });
            return true;
          }
          if (!chrome) acknowledgeSession(student);
          if (workRequest) body.uploadSessionId = student.telemetrySessionId;
          if (!editor && !chrome) student.lastSeen = Date.now();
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
            if (editor || !student.floating)
              advertiseCapture(student, body.helpCaptureReady);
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
              ...(editor || !student.floating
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

      if (action.endsWith("screen-share/frame")) {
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
        !action.endsWith("screen-share/signal") ||
        (role === "dashboard" && body.offer && !body.connectionId);
      const cacheable =
        signalCacheNeeded &&
        ![
          "connect",
          "disconnect",
          "suspend",
          "screen-share/frame",
          "chrome/screen-share/frame",
          "questions/list",
          "attachment",
        ].includes(action);
      const key = `${role}:${clientId}:${requestStudent?.telemetrySessionId ?? ""}:${action}:${id}`;
      const performAction = async () => {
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
        if (role === "dashboard" && action.endsWith("screen-share/signal"))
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
            chrome,
            connectId: id,
            token,
            authorized,
            normalizedWork: normalized,
            normalizedPath,
            secureStudent:
              mode === "tunnel" ||
              request.socket.encrypted === true ||
              isLocalDashboardRequest(request) ||
              (mode === "main" && chromeOrigin),
          });
        if (action === "work:sync" && body.uploadId) {
          if (!(await commitSlots.acquire(response)))
            return { status: 429, data: { error: "Upload commit busy" } };
          try {
            return await chunkUploads.commit(body, (snapshot, normalizedPath) =>
              students.get(body.seatId) === requestStudent &&
              authorized(requestStudent)
                ? invoke(
                    { ...body, workSnapshots: [snapshot] },
                    true,
                    normalizedPath,
                  )
                : { status: 404, data: { error: "Session changed" } },
            );
          } finally {
            commitSlots.release();
          }
        }
        return invoke(body);
      };
      const result = await (cacheable
        ? deduplication.execute(key, performAction)
        : performAction());
      if (
        role === "student" &&
        result.status === 200 &&
        [
          "connect",
          "disconnect",
          "chrome/disconnect",
          "chrome/cancel-registration",
        ].includes(action)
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
          .catch((error) =>
            log("warn", "upload_cleanup_failed", {
              code: error.code ?? "UPLOAD_CLEANUP_FAILED",
            }),
          );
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
          ? {
              ...result.data,
              ...lectureSettings?.get(),
              ...(surveyPath ? { surveyPath } : {}),
              ...(postSurveyPath ? { postSurveyPath } : {}),
            }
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
      if (largeSlotAcquired) {
        activeLargeRequests--;
        largeUploadSlots.release();
      }
      if (layoutRequest) activeLayoutRequests--;
    }
  };
  route.discardSeat = (seatId, keepSessionId = null) =>
    chunkUploads.discardSeat(seatId, keepSessionId).catch((error) =>
      log("warn", "upload_cleanup_failed", {
        code: error.code ?? "UPLOAD_CLEANUP_FAILED",
      }),
    );
  route.close = () => {
    for (const timer of lectureSignalTimers.values()) clearTimeout(timer);
    lectureSignalTimers.clear();
    largeUploadSlots.close();
    commitSlots.close();
    deduplication.clear();
    accessAttempts.clear();
    clientAccessAttempts.clear();
    legacyAccessAttempts.clear();
    return chunkUploads.close();
  };
  return route;
}
