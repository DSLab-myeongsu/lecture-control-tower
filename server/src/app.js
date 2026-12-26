import { createInstructorSignals } from "./services/instructorSignals.js";
import { createRealtimeSockets } from "./realtime/websocket.js";
import {
  requireAccessCode,
  unconfirmedRegistrationExpired,
} from "./services/studentAuth.js";
import { existsSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isLocalDashboardRequest } from "./http/localDashboard.js";
import { connectionMode } from "./http/connectionSecurity.js";
import { resolveSurveyCourse } from "./repositories/surveyCourses.js";
import { createSurveyHandler } from "./http/survey.js";
import { createReportsHandler } from "./http/reports.js";
import { createHandoutsHandler } from "./http/handouts.js";
import {
  authorizeRemoteDashboard,
  loginRemoteDashboard,
  createRemoteDashboardSite,
} from "./http/remoteDashboard.js";
import { readBinary, sendJson } from "./http/json.js";
import { createLectureSettings } from "./repositories/lectureSettings.js";
import { createAnalysisSettings } from "./repositories/analysisSettings.js";
import { createAgentToolBroker } from "./services/agentToolBroker.js";
import { createErrorAnalyzer } from "./services/errorAnalysis.js";

import { createActivityLogStore } from "./logging/activityLogs.js";
import { createOnlineQuestions } from "./repositories/onlineQuestions.js";
import { createHelpRequestStore } from "./repositories/helpRequests.js";
import { createSessionRevocationStore } from "./repositories/sessionRevocations.js";
import { createSeatLayoutStore } from "./repositories/seatLayout.js";
import { createTelemetryStore } from "./repositories/studentTelemetry.js";

import { createRequestHandler } from "./http/requestHandler.js";

import { createSessionActions } from "./services/sessionActions.js";
import { createEventStream } from "./realtime/eventStream.js";
import { createActionRoutes } from "./http/actionRoutes.js";
import { createRuntimeLogger } from "./logging/runtimeLogger.js";

import {
  editorBound,
  validEditorTicket,
  editorExpired,
  expireCapture,
  captureState,
  detachEditor,
  liveWorkspaceSnapshotId,
} from "./services/editorSession.js";
import { createAttachments } from "./repositories/studentAttachments.js";

const SESSION_TIMEOUT_MS = 40_000;
const SESSION_RECOVERY_MS = 5 * 60_000;
const CHROME_REGISTRATION_CONFIRM_MS = 45_000;

export function createLectureServer({
  sessionTimeoutMs = SESSION_TIMEOUT_MS,
  sessionRecoveryMs = SESSION_RECOVERY_MS,
  lectureId = null,
  lectureName = undefined,
  unifiedRunStorage = false,
  studentAccessCode,
  resetSeatLayout = false,
  historyFile = null,
  activityLogFile = null,
  layoutFile = null,
  sessionRevocationFile = layoutFile ? `${layoutFile}.revocations.json` : null,
  telemetryRoot = null,
  analysisSettingsFile = null,
  logger = () => {},
  errorAnalyzer = createErrorAnalyzer(),
  logLevel = "info",
  tlsOptions = null,
  dashboardAccessCode = null,
  instructorAccessCode = null,
  dashboardDistDirectory,
  stunUrls = ["stun:stun.l.google.com:19302"],
  maxConcurrentUploads = 4,
  maxConcurrentCommits = 2,
  allowExternalHttp = false,
  localCallArchive = false,
  surveyEnabled = false,
  surveyDatabase,
  developmentLaunch = null,
  developmentLaunchToken = null,
} = {}) {
  requireAccessCode(studentAccessCode);
  if (dashboardAccessCode !== null) {
    requireAccessCode(dashboardAccessCode, "DASHBOARD_ACCESS_CODE");
    if (dashboardAccessCode === studentAccessCode)
      throw new Error("Dashboard and student access codes must differ");
  }
  if (instructorAccessCode !== null) {
    requireAccessCode(instructorAccessCode, "INSTRUCTOR_ACCESS_CODE");
    if ([studentAccessCode, dashboardAccessCode].includes(instructorAccessCode))
      throw new Error(
        "Instructor access code must differ from other access codes",
      );
  }
  const students = new Map();
  const instructorSignals = createInstructorSignals(
    students,
    instructorAccessCode,
    () => onlineQuestions.forInstructor(),
    {
      history: () => onlineQuestions.instructorHistory(),
      complete: (id, expectedRevision) => {
        const result = onlineQuestions.completeProfessor(id, expectedRevision);
        if (!result.error && !result.replayed) {
          notify("online-question-changed", result.question);
          realtimeSockets?.wake(students.get(result.question.seatId));
        }
        return result;
      },
    },
  );
  let realtimeSockets;
  const agentTools = createAgentToolBroker({
    onPending: (student) => realtimeSockets?.wake(student),
    onCancelled: (student) => realtimeSockets?.wake(student),
  });
  // 일시 단절 좌석은 복구 기간 동안 원래 수강생에게 예약된다.
  const recoverableStudents = new Map();

  const lectureSettings = createLectureSettings(
    lectureName ?? (unifiedRunStorage ? (lectureId ?? undefined) : undefined),
  );
  if (lectureName !== undefined || unifiedRunStorage)
    lectureId = lectureSettings.get().lectureName;
  // 로그 저장소 초기화 중 발생한 오류는 런타임 로거 생성 이후 기록한다.
  const startupActivityErrors = [];
  let reportActivityWriteError = (error) => startupActivityErrors.push(error);
  const activityLogs = createActivityLogStore(activityLogFile, {
    lectureId,
    lectureName:
      lectureName !== undefined || unifiedRunStorage
        ? lectureSettings.get().lectureName
        : null,
    onWriteError: (error) => reportActivityWriteError(error),
  });
  const attachments = createAttachments({
    runDirectory: activityLogs.runDirectory,
    onWriteError: (error) => reportActivityWriteError(error),
  });
  const scoped = unifiedRunStorage && activityLogs.runDirectory;
  if (scoped) {
    // 운영 설정은 동일 강의의 직전 실행에서만 복사하고 이후 변경은 현재 실행에 기록한다.
    const previousRun = activityLogs
      .listRuns()
      .find(
        (item) =>
          (item.storageKey ?? item.lectureName ?? item.lectureId) ===
            activityLogs.storageKey && item.id !== activityLogs.run.id,
      );
    const previousDirectory =
      previousRun &&
      join(
        activityLogs.runRoot,
        previousRun.storageKey ??
          previousRun.lectureName ??
          previousRun.lectureId,
        previousRun.id,
      );
    const scopedFile = (name) => {
      const destination = join(activityLogs.runDirectory, name);
      if (previousDirectory && existsSync(join(previousDirectory, name)))
        copyFileSync(join(previousDirectory, name), destination);
      return destination;
    };
    layoutFile = scopedFile("seat-layout.json");
    sessionRevocationFile = scopedFile("session-revocations.json");
    // 기존 강의의 접속 폐기 기록을 유지한다.
    if (
      !existsSync(sessionRevocationFile) &&
      previousDirectory &&
      existsSync(join(previousDirectory, "seat-security.json"))
    )
      copyFileSync(
        join(previousDirectory, "seat-security.json"),
        sessionRevocationFile,
      );
    analysisSettingsFile = scopedFile("analysis-settings.json");
  }
  if (
    !scoped &&
    sessionRevocationFile &&
    layoutFile &&
    !existsSync(sessionRevocationFile) &&
    existsSync(`${layoutFile}.security.json`)
  )
    copyFileSync(`${layoutFile}.security.json`, sessionRevocationFile);
  const analysisSettings = createAnalysisSettings(analysisSettingsFile);
  let invalidSavedLayout = false;
  const seatLayout = createSeatLayoutStore(layoutFile, {
    reset: resetSeatLayout,
    recoverMissing: Boolean(
      sessionRevocationFile && existsSync(sessionRevocationFile),
    ),
    onInvalid: () => {
      invalidSavedLayout = true;
    },
  });
  const revokedClients = createSessionRevocationStore(
    sessionRevocationFile,
    lectureId,
    seatLayout.snapshot().generation,
  );
  const onlineQuestions = createOnlineQuestions(
    scoped
      ? join(activityLogs.runDirectory, "questions.json")
      : historyFile
        ? `${historyFile}.questions.json`
        : null,
    lectureId,
    activityLogs.run.id,
  );
  const helpRequests = createHelpRequestStore(historyFile, activityLogs.run, {
    lectureId,
    layoutGeneration: seatLayout.snapshot().generation,
    ...(scoped
      ? { sharedRunRoot: join(activityLogs.runRoot, activityLogs.storageKey) }
      : {}),
  });
  const telemetryStore = createTelemetryStore(
    scoped
      ? join(activityLogs.runRoot, activityLogs.storageKey)
      : telemetryRoot,
    activityLogs.run,
    { nested: Boolean(scoped) },
  );

  const { log, withRequest } = createRuntimeLogger({
    runId: activityLogs.run.id,
    sink: logger,
    level: logLevel,
  });

  reportActivityWriteError = (error) =>
    log("error", "activity_log_write_failed", {
      code: error.code ?? "unknown",
      filePath: error.path,
      stage: error.syscall,
    });
  for (const error of startupActivityErrors) reportActivityWriteError(error);
  startupActivityErrors.length = 0;

  if (invalidSavedLayout)
    log("warn", "saved_seat_layout_invalid", {
      detail: "기본 좌석 배치로 초기화",
    });

  function snapshot() {
    const recovering = [...recoverableStudents.values()].filter(
      (entry) => entry.expiresAt > Date.now(),
    );
    return [
      ...students.values(),
      ...recovering.map((entry) => entry.student),
    ].map((student) => {
      const isConnected = students.get(student.seatId) === student;
      const activeRequest = helpRequests.activeFor(student);
      return {
        seatId: student.seatId,
        seatNumber: seatLayout.numberFor(student.seatId) ?? student.seatNumber,
        isConnected,
        ...(student.floating
          ? {
              floating: true,
              editorConnected: editorBound(student),
              editorWorkReady: Boolean(liveWorkspaceSnapshotId(student)),
              helpCapture: captureState(student, activeRequest),
            }
          : {}),
        isRecovering: !isConnected,
        sessionId: student.telemetrySessionId,
        screenShareAvailable:
          student.screenShareAvailable === true &&
          (student.chromeOwner || !student.floating || editorBound(student)),
        screenShareRequestState: student.screenShareRequestState ?? null,
        hasHelpRequest: Boolean(activeRequest),
        activeHelpRequestId: activeRequest?.id ?? null,
        hasError:
          isConnected &&
          ((student.telemetry?.diagnostics.counts.errors ?? 0) > 0 ||
            student.telemetry?.runtimeError === true),
        telemetrySummary:
          isConnected && student.telemetry
            ? {
                counts: student.telemetry.diagnostics.counts,
                runtimeError: student.telemetry.runtimeError,
                monitoring: student.telemetry.monitoring,
                receivedAt: student.telemetry.receivedAt,
              }
            : null,
        lastPingAt: student.lastPingAt,
      };
    });
  }

  let transport;
  function broadcastStudents() {
    transport?.emitStudents();
    realtimeSockets?.emitInstructorSignals();
  }

  function broadcastHelpRequests() {
    transport?.emit("help-requests", helpRequests.snapshot());
  }

  function broadcastActivityLogs() {
    transport?.emit("activity-logs-changed", {});
  }

  // 호출의 상태가 확정되면 로그가 실패하더라도 화면은 최신 상태로 갱신한다.
  function flushHelpActivity() {
    const changed = helpRequests.flushActivity(
      activityLogs.recordHelp,
      (error) =>
        log("error", "help_activity_write_failed", {
          code: error.code ?? "unknown",
        }),
    );
    if (changed) broadcastActivityLogs();
    return changed;
  }
  const flushHelpLinks = () =>
    helpRequests.flushLinks(telemetryStore.writePendingHelpLink, (error) =>
      log("error", "telemetry_link_failed", { code: error.code ?? "unknown" }),
    );
  flushHelpActivity();
  void flushHelpLinks();
  const pendingFinalizations = new Map();

  // 일시 단절의 호출은 유지하고, 최종 종료 시에만 미처리 호출을 종료한다.
  function finalizeStudent(student, reason) {
    const request = helpRequests.activeFor(student);
    if (!request) {
      pendingFinalizations.delete(student.telemetrySessionId);
      return;
    }
    try {
      const result = helpRequests.cancel(student, request.id, reason);
      if (result.error) return;
      attachments.remove(request.id);
      pendingFinalizations.delete(student.telemetrySessionId);
      broadcastHelpRequests();
      flushHelpActivity();
    } catch (error) {
      pendingFinalizations.set(student.telemetrySessionId, { student, reason });
      log("error", "help_session_finalize_failed", {
        seatId: student.seatId,
        code: error.code ?? "unknown",
      });
    }
  }

  function releaseRecovery(seatId, student, reason, { explicit = false } = {}) {
    if (recoverableStudents.get(seatId)?.student !== student) return false;
    if (explicit || student.chromeOwner)
      revokedClients.closeRegistration(student);
    recoverableStudents.delete(seatId);
    finalizeStudent(student, reason);
    broadcastStudents();
    return true;
  }

  function removeStudent(student, detail, recoverable = false) {
    // 정상적인 일시 단절은 복구할 수 있어야 하며, 명시적 반납만 등록 요청을 영구 폐기한다.
    if (!recoverable && !revokedClients.has(student.clientId))
      revokedClients.closeRegistration(student);
    const seatNumber =
      seatLayout.numberFor(student.seatId) ?? student.seatNumber;
    if (student.floating) detachEditor(student);
    delete student.directCapture;
    agentTools.cancel(student);
    students.delete(student.seatId);
    realtimeSockets?.closeStudent(student);
    if (recoverable) {
      delete student.screenShare;
      student.screenShareInvite = null;
      student.acceptedScreenShareInvite = null;
      student.screenShareRequestState = null;
      student.screenShareRequestExpiresAt = null;
      recoverableStudents.set(student.seatId, {
        student,
        expiresAt: Date.now() + sessionRecoveryMs,
      });
    } else {
      recoverableStudents.delete(student.seatId);
      finalizeStudent(student, detail);
    }
    transport?.emit("screen:ended", { seatId: student.seatId });
    transport?.emit("work:changed", { seatId: student.seatId });
    log(
      detail.includes("응답 시간 초과") ? "warn" : "info",
      "student_disconnected",
      { seatId: student.seatId, seatNumber, detail },
    );
    broadcastStudents();
    try {
      activityLogs.recordConnection(
        {
          ...student,
          seatNumber:
            seatLayout.numberFor(student.seatId) ?? student.seatNumber,
        },
        "student_disconnected",
        detail,
      );
      broadcastActivityLogs();
    } catch (error) {
      log("error", "activity_log_write_failed", {
        code: error.code ?? "unknown",
      });
      return false;
    }
    return true;
  }

  function forceDisconnect(seatId, sessionId) {
    const active = students.get(seatId);
    const recovery = recoverableStudents.get(seatId);
    const student =
      active ?? (recovery?.expiresAt > Date.now() ? recovery.student : null);
    if (!student || student.telemetrySessionId !== sessionId) return false;
    revokedClients.add(student.clientId);
    if (active) removeStudent(student, "조교에 의한 연결 해제");
    else {
      releaseRecovery(seatId, student, "조교에 의한 연결 해제");
      log("info", "student_recovery_released", { seatId });
    }
    return true;
  }

  const notify = (event, payload) => {
    transport?.emit(event, payload);
    if (event === "online-question-changed")
      realtimeSockets?.emitInstructorSignals();
  };
  const requestHandler = createRequestHandler({
    agentTools,
    students,
    telemetryStore,
    activityLogs,
    helpRequests,
    errorAnalyzer,
    analysisSettings,
    lectureSettings,
    log,
    notify,
  });
  const handleAction = createSessionActions({
    analyzeHelp: requestHandler.analyzeHelp,
    attachments,
    stunUrls,
    onlineQuestions,
    students,
    recoverableStudents,
    revokedClients,
    forceDisconnect,
    releaseRecovery,
    lectureId,
    seatLayout,
    activityLogs,
    helpRequests,
    telemetryStore,
    log,
    broadcastStudents,
    broadcastHelpRequests,
    broadcastActivityLogs,
    flushHelpActivity,
    removeStudent,
    notify,
    wakeStudent: (student) => realtimeSockets?.wake(student),
    screenFrame: (seatId, share) => transport?.screenFrame(seatId, share),
  });
  transport = createEventStream({
    onlineQuestions,
    activityLogs,
    seatLayout,
    snapshot,
    helpRequests,
    onEvent: (event, payload, legacyPayload) =>
      realtimeSockets?.emit(event, payload, legacyPayload),
  });
  realtimeSockets = createRealtimeSockets({
    students,
    revokedClients,
    runId: activityLogs.run.id,
    dashboardAccessCode,
    instructorSignals,
    transport,
    routeAction: (...args) => routeAction(...args),
    adaptiveHeartbeat: sessionTimeoutMs >= 35_000,
    log,
  });
  function onDetach(student, options) {
    realtimeSockets?.closeStudent(student);
    detachEditor(student, options);
    agentTools.cancel(student);
    if (student.screenShare?.channel !== "chrome")
      notify("screen:ended", { seatId: student.seatId });
    notify("work:changed", { seatId: student.seatId });
    broadcastStudents();
  }
  const surveyCourse = resolveSurveyCourse(lectureSettings.get().lectureName);
  const routeAction = createActionRoutes({
    lectureSettings,
    studentAccessCode,
    revokedClients,
    agentTools,
    onlineQuestions,
    students,
    recoverableStudents,
    releaseRecovery,
    broadcastStudents,
    broadcastInstructorSignals: () => realtimeSockets?.emitInstructorSignals(),
    handleAction,
    onDetach,
    activityLogs,
    seatLayout,
    helpRequests,
    events: transport,
    log,
    maxConcurrentUploads,
    maxConcurrentCommits,
    surveyPath:
      surveyEnabled && surveyCourse
        ? `/surveys/${surveyCourse}/survey`
        : undefined,
    postSurveyPath:
      surveyEnabled && surveyCourse
        ? `/surveys/${surveyCourse}/evaluation`
        : undefined,
  });
  const serveDashboard = createRemoteDashboardSite(dashboardDistDirectory);
  const survey = surveyEnabled
    ? createSurveyHandler({ database: surveyDatabase })
    : null;
  const reports = createReportsHandler();
  const handouts = createHandoutsHandler();
  const dispatch = async (request, response) => {
    try {
      const mode = connectionMode(request, allowExternalHttp);
      if (!mode)
        return sendJson(response, 403, { error: "External HTTPS required" });
      const path = new URL(request.url, "http://localhost").pathname;
      if (path.startsWith("/api/instructor/"))
        return await instructorSignals.handle(request, response, path, mode);
      // 개발 전용 기능은 로컬 연결 및 일회성 실행 토큰으로 제한한다.
      if (developmentLaunch && path === "/dashboard/dev-editor") {
        if (mode !== "main")
          return sendJson(response, 403, { error: "Local development only" });
        if (
          request.method === "POST" &&
          request.headers.authorization === `Bearer ${developmentLaunchToken}`
        ) {
          let identity;
          try {
            identity = JSON.parse(
              (await readBinary(request, 4096)).toString("utf8"),
            );
            const student = students.get(identity?.seatId);
            if (
              identity?.serverUrl !== "http://localhost:3000" ||
              identity.runId !== activityLogs.run.id ||
              !student?.chromeOwner ||
              student.clientId !== identity.clientId ||
              student.floatingShare !== true ||
              typeof identity.ticket !== "string" ||
              !validEditorTicket(student, identity.ticket)
            )
              throw new Error("Invalid identity");
          } catch {
            return sendJson(response, 400, {
              error: "Invalid development launch",
            });
          }
          try {
            await developmentLaunch({
              serverUrl: identity.serverUrl,
              seatId: identity.seatId,
              clientId: identity.clientId,
              runId: identity.runId,
              ticket: identity.ticket,
            });
            return response.writeHead(204).end();
          } catch (error) {
            log("error", "development_editor_launch_failed", {
              code: error.code ?? "unknown",
              seatId: identity.seatId,
            });
            return sendJson(response, 503, {
              error: "VS Code development launch failed",
            });
          }
        }
        return sendJson(response, 403, {
          error: "Development launch rejected",
        });
      }
      const dashboardApi = path.startsWith("/api/dashboard/");
      const surveyAdmin =
        path === "/survey-admin" || path.startsWith("/survey-admin/");
      const surveyPublic = path.startsWith("/surveys/");
      const dashboardPage =
        path === "/" ||
        path === "/dashboard" ||
        path.startsWith("/dashboard/") ||
        path.startsWith("/assets/") ||
        ["/favicon.svg", "/favicon.webp"].includes(path);
      if (path === "/dashboard-login") {
        if (!dashboardAccessCode)
          return sendJson(response, 403, { error: "Dashboard disabled" });
        return await loginRemoteDashboard(
          request,
          response,
          dashboardAccessCode,
        );
      }
      if (dashboardApi || dashboardPage || surveyAdmin) {
        if (mode === "main" && !isLocalDashboardRequest(request))
          return sendJson(response, 403, { error: "Local dashboard only" });
        if (mode !== "main") {
          if (!dashboardAccessCode)
            return sendJson(response, 403, { error: "Dashboard disabled" });
          if (
            !authorizeRemoteDashboard(
              request,
              response,
              dashboardAccessCode,
              dashboardApi || surveyAdmin,
            )
          )
            return;
        }
        if (surveyAdmin) {
          if (!survey)
            return sendJson(response, 404, { error: "Survey unavailable" });
          response.setHeader("X-Frame-Options", "SAMEORIGIN");
          return await survey(request, response, path, true);
        }
        // 리포트 승인과 강의 자료 관리 요청은 리포트 기능에서 처리한다.
        if (path.startsWith("/api/dashboard/reports"))
          return await reports(request, response, path);
        if (dashboardPage) {
          if (path === "/dashboard") {
            response.writeHead(302, { Location: "/dashboard/" });
            return response.end();
          }
          return await serveDashboard(
            request,
            response,
            path.startsWith("/dashboard/") ? path.slice(10) : path,
          );
        }
      } else if (surveyPublic) {
        if (!survey)
          return sendJson(response, 404, { error: "Survey unavailable" });
        return await survey(request, response, path, false);
      } else if (path === "/handouts" || path.startsWith("/handouts/")) {
        // 강의 후 설문을 제출한 수강생에게 추가 자료를 전달한다.
        return await handouts(request, response, path);
      } else if (path !== "/api/health" && !path.startsWith("/api/student/")) {
        return sendJson(response, 404, { error: "Not found" });
      }
      if (dashboardApi) {
        if (path === "/api/dashboard/snapshot" && request.method === "GET") {
          const query = new URL(request.url, "http://localhost").searchParams;
          return sendJson(
            response,
            200,
            transport.snapshotSince(
              query.get("runId"),
              query.get("cursor"),
              query.get("studentDelta") === "1",
            ),
          );
        }
        if (
          path === "/api/dashboard/screen-frame" &&
          request.method === "GET"
        ) {
          const query = new URL(request.url, "http://localhost").searchParams;
          const seatId = query.get("seatId");
          if (!seatId)
            return sendJson(response, 400, { error: "Seat ID required" });
          const share = students.get(seatId)?.screenShare;
          const frameAt = share?.frameUpdatedAt ?? share?.updatedAt ?? 0;
          const active = Boolean(share?.frame && Date.now() - frameAt <= 15000);
          const version = active ? `${share.id}:${frameAt}` : "none";
          if (version === query.get("version")) {
            response.writeHead(204);
            return response.end();
          }
          return sendJson(response, 200, {
            seatId,
            version,
            frame: active ? share.frame.toString("base64") : null,
          });
        }
      }
      if (!(await routeAction(request, response, mode)))
        await requestHandler(request, response, {
          showCallArchive: localCallArchive && mode === "main",
        });
    } catch (error) {
      log("error", "http_dispatch_failed", {
        code: error.code ?? "HTTP_DISPATCH_FAILED",
        stage: "dispatch",
        errorType: error.name,
        statusCode: 500,
      });
      if (response.destroyed) return;
      if (!response.headersSent)
        sendJson(response, 500, {
          error: "Server processing failed",
          code: "HTTP_DISPATCH_FAILED",
        });
      else response.end();
    }
  };
  const server = tlsOptions
    ? createHttpsServer(tlsOptions, withRequest(dispatch))
    : createServer(withRequest(dispatch));
  realtimeSockets.attach(server);
  server.closeEventStreams = () => {
    requestHandler.close();
    realtimeSockets.close();
    transport.close();
  };
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    requestHandler.prune();
    activityLogs.flushPending();
    for (const { student, reason } of pendingFinalizations.values())
      finalizeStudent(student, reason);
    flushHelpActivity();
    void flushHelpLinks();
    let studentsChanged = false;
    for (const student of students.values()) {
      if (editorExpired(student)) onDetach(student, { preserveSession: true });
      else if (expireCapture(student)) studentsChanged = true;
      // 응답 수신이 확인되지 않은 등록은 재접속 예약 없이 반납한다.
      if (
        student.chromeOwner &&
        unconfirmedRegistrationExpired(student, CHROME_REGISTRATION_CONFIRM_MS)
      ) {
        removeStudent(student, "Chrome 등록 확인 시간 초과");
        continue;
      }
      if (
        now - student.lastSeen >
        (student.chromeOwner
          ? Math.max(sessionTimeoutMs, 90_000)
          : sessionTimeoutMs)
      ) {
        removeStudent(
          student,
          student.chromeOwner
            ? "응답 시간 초과 (Chrome 종료 또는 네트워크 단절)"
            : "응답 시간 초과 (VS Code 종료 또는 네트워크 단절)",
          true,
        );
        continue;
      }
      if (
        student.screenShareRequestExpiresAt &&
        student.screenShareRequestExpiresAt <= now &&
        ["pending", "accepted", "student_pending"].includes(
          student.screenShareRequestState,
        )
      ) {
        student.screenShareInvite = null;
        student.acceptedScreenShareInvite = null;
        student.screenShareRequestState = "expired";
        student.screenShareRequestExpiresAt = null;
        studentsChanged = true;
      }
      if (student.screenShare && now - student.screenShare.updatedAt > 60000) {
        delete student.screenShare;
        studentsChanged = true;
        transport.emit("screen:ended", { seatId: student.seatId });
      }
    }
    if (studentsChanged) broadcastStudents();
    for (const [seatId, entry] of recoverableStudents) {
      if (entry.expiresAt <= now || !seatLayout.numberFor(seatId)) {
        releaseRecovery(seatId, entry.student, "재접속 대기 시간 만료");
      }
    }
  }, 1000);
  cleanupTimer.unref();
  server.on("listening", () => {
    const address = server.address();
    log("info", "server_started", {
      address: address.address,
      port: address.port,
    });
  });
  server.on("error", (error) => {
    log("error", "server_error", { code: error.code ?? "unknown" });
  });
  server.on("close", () => {
    clearInterval(cleanupTimer);
    attachments.clear();
    activityLogs.flushPending();
    pendingFinalizations.clear();
    recoverableStudents.clear();
    students.clear();
    routeAction.close();
    telemetryStore.close();
    requestHandler.close();
    realtimeSockets.close();
    transport.close();
    log("info", "server_stopped");
  });
  return server;
}
