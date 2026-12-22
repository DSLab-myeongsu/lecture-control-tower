import { createRealtimeSockets } from "./realtime/websocket.js";
import { requireAccessCode } from "./services/studentAuth.js";
import { existsSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isLocalDashboardRequest } from "./http/localDashboard.js";
import {
  authorizeRemoteDashboard,
  loginRemoteDashboard,
  createRemoteDashboardSite,
} from "./http/remoteDashboard.js";
import { sendJson } from "./http/json.js";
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
  editorExpired,
  expireCapture,
  captureState,
  detachEditor,
  createAttachments,
  liveWorkspaceSnapshotId,
} from "./services/floating.js";
const SESSION_TIMEOUT_MS = 40_000;
const SESSION_RECOVERY_MS = 5 * 60_000;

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
  tunnelEnabled = false,
  dashboardTunnelEnabled = false,
  dashboardAccessCode = null,
  dashboardDistDirectory,
  stunUrls = ["stun:stun.l.google.com:19302"],
  maxConcurrentUploads = 4,
  maxConcurrentCommits = 2,
  allowExternalHttp = false,
  localCallArchive = false,
} = {}) {
  requireAccessCode(studentAccessCode);
  if (dashboardTunnelEnabled) {
    requireAccessCode(dashboardAccessCode, "DASHBOARD_ACCESS_CODE");
    if (dashboardAccessCode === studentAccessCode)
      throw new Error("Dashboard and student access codes must differ");
  }
  const attachments = createAttachments();
  const students = new Map();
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
              signal: student.signal ?? null,
            }
          : {}),
        isRecovering: !isConnected,
        sessionId: student.telemetrySessionId,
        screenShareAvailable:
          student.screenShareAvailable === true &&
          (!student.floating || editorBound(student)),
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
    if (explicit) revokedClients.closeRegistration(student);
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

  const notify = (event, payload) => transport?.emit(event, payload);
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
    students,
    activityLogs,
    seatLayout,
    snapshot,
    helpRequests,
    log,
    onEvent: (event, payload, legacyPayload) =>
      realtimeSockets?.emit(event, payload, legacyPayload),
  });
  realtimeSockets = createRealtimeSockets({
    students,
    revokedClients,
    runId: activityLogs.run.id,
    dashboardAccessCode,
    transport,
    routeAction: (...args) => routeAction(...args),
    adaptiveHeartbeat: sessionTimeoutMs >= 35_000,
    log,
  });
  function onDetach(student) {
    realtimeSockets?.closeStudent(student);
    detachEditor(student);
    agentTools.cancel(student);
    notify("screen:ended", { seatId: student.seatId });
    notify("work:changed", { seatId: student.seatId });
    broadcastStudents();
  }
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
    handleAction,
    onDetach,
    activityLogs,
    seatLayout,
    helpRequests,
    events: transport,
    log,
    maxConcurrentUploads,
    maxConcurrentCommits,
  });
  const serveDashboard = createRemoteDashboardSite(dashboardDistDirectory);
  const dispatch = (mode) => async (request, response) => {
    try {
      if (
        mode === "main" &&
        !allowExternalHttp &&
        !/^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(
          request.socket.remoteAddress ?? "",
        )
      )
        return sendJson(response, 403, { error: "External HTTPS required" });
      const path = new URL(request.url, "http://localhost").pathname;
      const dashboardApi = path.startsWith("/api/dashboard/");
      if (mode === "dashboard") {
        if (path === "/dashboard-login")
          return await loginRemoteDashboard(
            request,
            response,
            dashboardAccessCode,
          );
        if (path.startsWith("/api/") && !dashboardApi)
          return sendJson(response, 403, { error: "Dashboard endpoint only" });
        if (
          !authorizeRemoteDashboard(
            request,
            response,
            dashboardAccessCode,
            dashboardApi,
          )
        )
          return;
        if (!dashboardApi) return await serveDashboard(request, response, path);
        if (
          path === "/api/dashboard/events" ||
          path === "/api/dashboard/screen-share/subscribe"
        )
          return sendJson(response, 404, { error: "Use dashboard polling" });
      } else if (mode === "main") {
        if (dashboardApi && !isLocalDashboardRequest(request))
          return sendJson(response, 403, { error: "Local dashboard only" });
      } else {
        if (path !== "/api/health" && !path.startsWith("/api/student/"))
          return sendJson(response, 403, { error: "Student endpoint only" });
        // Tunnel의 HTTPS 전달 헤더는 전용 루프백 리스너에서만 신뢰한다.
        if (
          mode === "tunnel" &&
          (!/^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(
            request.socket.remoteAddress ?? "",
          ) ||
            request.headers["x-forwarded-proto"] !== "https")
        )
          return sendJson(response, 403, { error: "HTTPS tunnel required" });
      }
      if (mode === "main" || mode === "dashboard") {
        if (path === "/api/dashboard/poll" && request.method === "GET") {
          const query = new URL(request.url, "http://localhost").searchParams;
          return sendJson(
            response,
            200,
            transport.poll(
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
          const active = share?.frame && Date.now() - share.updatedAt <= 15000;
          const version = active ? `${share.id}:${share.updatedAt}` : "none";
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
  const server = createServer(withRequest(dispatch("main")));
  const studentTlsServer = tlsOptions
    ? createHttpsServer(tlsOptions, withRequest(dispatch("tls")))
    : null;
  server.studentTlsServer = studentTlsServer;
  studentTlsServer?.on("listening", () => {
    const address = studentTlsServer.address();
    log("info", "student_https_started", {
      address: address.address,
      port: address.port,
    });
  });

  const studentTunnelServer = tunnelEnabled
    ? createServer(withRequest(dispatch("tunnel")))
    : null;
  server.studentTunnelServer = studentTunnelServer;
  studentTunnelServer?.on("listening", () => {
    const address = studentTunnelServer.address();
    log("info", "student_tunnel_started", {
      address: address.address,
      port: address.port,
    });
  });

  const dashboardTunnelServer = dashboardTunnelEnabled
    ? createServer(withRequest(dispatch("dashboard")))
    : null;
  server.dashboardTunnelServer = dashboardTunnelServer;
  dashboardTunnelServer?.on("listening", () => {
    const address = dashboardTunnelServer.address();
    log("info", "dashboard_tunnel_started", {
      address: address.address,
      port: address.port,
    });
  });

  for (const [listener, mode] of [
    [server, "main"],
    [studentTlsServer, "tls"],
    [studentTunnelServer, "tunnel"],
    [dashboardTunnelServer, "dashboard"],
  ])
    realtimeSockets.attach(listener, mode);
  server.closeEventStreams = () => {
    requestHandler.close();
    realtimeSockets.close();
    transport.close();
  };
  const cleanupTimer = setInterval(() => {
    requestHandler.prune();
    activityLogs.flushPending();
    for (const { student, reason } of pendingFinalizations.values())
      finalizeStudent(student, reason);
    flushHelpActivity();
    void flushHelpLinks();
    for (const student of students.values()) {
      if (editorExpired(student)) onDetach(student);
      else if (expireCapture(student)) broadcastStudents();
      if (Date.now() - student.lastSeen > sessionTimeoutMs) {
        removeStudent(
          student,
          "응답 시간 초과 (VS Code 종료 또는 네트워크 단절)",
          true,
        );
      }
    }
    for (const [seatId, entry] of recoverableStudents) {
      if (entry.expiresAt <= Date.now() || !seatLayout.numberFor(seatId)) {
        releaseRecovery(seatId, entry.student, "재접속 대기 시간 만료");
      }
    }
    for (const student of students.values()) {
      if (
        student.screenShareRequestExpiresAt &&
        student.screenShareRequestExpiresAt <= Date.now() &&
        ["pending", "accepted"].includes(student.screenShareRequestState)
      ) {
        student.screenShareInvite = null;
        student.acceptedScreenShareInvite = null;
        student.screenShareRequestState = "expired";
        student.screenShareRequestExpiresAt = null;
      }
    }
    for (const student of students.values())
      if (
        student.screenShare &&
        Date.now() - student.screenShare.updatedAt > 60000
      ) {
        delete student.screenShare;
        transport.emit("screen:ended", { seatId: student.seatId });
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
    recoverableStudents.clear();
    routeAction.close();
    telemetryStore.close();
    requestHandler.close();
    realtimeSockets.close();
    transport.close();
    studentTlsServer?.close();
    studentTlsServer?.closeAllConnections();
    studentTunnelServer?.close();
    studentTunnelServer?.closeAllConnections();
    dashboardTunnelServer?.close();
    dashboardTunnelServer?.closeAllConnections();
    log("info", "server_stopped");
  });
  return server;
}
