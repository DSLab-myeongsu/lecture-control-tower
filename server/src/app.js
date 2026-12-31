import { clearPendingDiagnosisSnapshots } from "./services/diagnosisHistory.js";
import { closeAnalysisTokenWorkers } from "./services/analysisBudget.js";
import { createInstructorSignals } from "./services/instructorSignals.js";
import { createRealtimeSockets } from "./realtime/websocket.js";
import {
  requireAccessCode,
  unconfirmedRegistrationExpired,
} from "./services/studentAuth.js";
import {
  existsSync,
  copyFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isLocalDashboardRequest } from "./http/localDashboard.js";
import { connectionMode } from "./http/connectionSecurity.js";
import { resolveSurveyCourse } from "./repositories/surveyCourses.js";
import { createSurveyHandler } from "./http/survey.js";
import { createReportsHandler, REPORTS_PATH } from "./http/reports.js";
import { createHandoutsHandler, HANDOUTS_PATH } from "./http/handouts.js";
import {
  authorizeRemoteDashboard,
  loginRemoteDashboard,
  createRemoteDashboardSite,
} from "./http/remoteDashboard.js";
import { createUploadWorkerPool, readBinary, sendJson } from "./http/json.js";
import { createLectureSettings } from "./repositories/lectureSettings.js";
import { createAnalysisSettings } from "./repositories/analysisSettings.js";
import { createAgentToolBroker } from "./services/agentToolBroker.js";
import { createErrorAnalyzer } from "./services/errorAnalysis.js";

import { createActivityLogStore } from "./logging/activityLogs.js";
import { closeJournalWorkers } from "./logging/jsonJournal.js";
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
import { createRuntimeJournal } from "./logging/runtimeJournal.js";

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
const RUNTIME_LOG_FILENAME = /^runtime(?:\.\d{6})?\.jsonl$/i;

function hasPrunableRunArtifacts(runDirectory) {
  try {
    if (existsSync(join(runDirectory, "telemetry"))) return true;
    if (existsSync(join(runDirectory, "attachments"))) return true;
    for (const entry of readdirSync(runDirectory, { withFileTypes: true })) {
      if (entry.isFile() && RUNTIME_LOG_FILENAME.test(entry.name)) return true;
    }
  } catch {
    // 개별 디렉터리 조회 실패는 무시한다.
  }
  return false;
}

function hasStoredRunArtifacts(runDirectory) {
  if (existsSync(join(runDirectory, "survey-seat-layout.json"))) return true;
  const questionsFile = join(runDirectory, "questions.jsonl");
  if (existsSync(questionsFile) && statSync(questionsFile).size > 0)
    return true;
  const attachmentsDir = join(runDirectory, "attachments");
  if (existsSync(attachmentsDir) && readdirSync(attachmentsDir).length > 0)
    return true;
  const telemetryDir = join(runDirectory, "telemetry");
  if (existsSync(telemetryDir)) {
    for (const entry of readdirSync(telemetryDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) return true;
      if (
        entry.isDirectory() &&
        readdirSync(join(telemetryDir, entry.name)).length > 0
      )
        return true;
    }
  }
  return false;
}

function isEmptyStoredRunDirectory(runDirectory) {
  try {
    for (const name of ["activity.jsonl", "help-requests.jsonl"]) {
      const file = join(runDirectory, name);
      if (existsSync(file) && statSync(file).size > 0) return false;
    }
    if (hasStoredRunArtifacts(runDirectory)) return false;
    for (const entry of readdirSync(runDirectory, { withFileTypes: true })) {
      if (entry.isFile() && RUNTIME_LOG_FILENAME.test(entry.name)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function cleanupEmptyDevelopmentRunDirectory(
  runDirectory,
  activityLogs,
  helpRequests,
) {
  try {
    if (
      activityLogs.snapshot().length > 0 ||
      helpRequests.snapshot().length > 0
    )
      return;
    if (hasStoredRunArtifacts(runDirectory)) return;
    rmSync(runDirectory, { recursive: true, force: true });
  } catch {
    // 개발용 빈 실행 디렉터리 정리 실패는 종료 흐름에 영향을 주지 않는다.
  }
}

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
  runtimeLogLevel = logLevel,
  runtimeLogMaxBytes = 10 * 1024 * 1024,
  runtimeLogMaxArchives = 10,
  runLogRetentionDays = 14,
  reportPort = undefined,
  handoutCacheMaxBytes = undefined,
  tlsOptions = null,
  dashboardAccessCode = null,
  instructorAccessCode = null,
  instructorExtensionIds = null,
  requireInstructorAllowlist = false,
  dashboardDistDirectory,
  dashboardDevelopmentUrl = null,
  stunUrls = ["stun:stun.l.google.com:19302"],
  maxConcurrentUploads = 16,
  maxConcurrentCommits = 4,
  maxConcurrentAnalyses = 2,
  allowExternalHttp = false,
  localCallArchive = false,
  surveyEnabled = false,
  surveyDatabase,
  developmentLaunch = null,
  developmentMode = false,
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
  let runtimeLog = () => {};
  let surveyRevision = 0;
  const instructorSignals = createInstructorSignals(
    students,
    instructorAccessCode,
    () => onlineQuestions.forInstructor(),
    {
      allowedExtensionIds: instructorExtensionIds,
      requireAllowlist: requireInstructorAllowlist,
      history: () => onlineQuestions.instructorHistory(),
      surveyRevision: () => (surveyEnabled ? surveyRevision : undefined),
      surveyResults: surveyEnabled
        ? (request, response, path) =>
            survey(request, response, path, true, true)
        : null,
      complete: (id, expectedRevision) => {
        const result = onlineQuestions.completeProfessor(id, expectedRevision);
        if (!result.error && !result.replayed) {
          notify("online-question-changed", result.question);
          realtimeSockets?.wake(students.get(result.question.seatId));
        }
        return result;
      },
      log: (severity, event, fields) => runtimeLog(severity, event, fields),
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
    analysisSettingsFile = scopedFile("analysis-settings.json");
  }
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
  if (surveyEnabled && !scoped)
    activityLogs.saveSurveySeatLayout(seatLayout.snapshot());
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

  let lastRuntimeWriteErrorAt = 0;
  const reportRuntimeWriteError = (error) => {
    const now = Date.now();
    if (now - lastRuntimeWriteErrorAt < 30_000) return;
    lastRuntimeWriteErrorAt = now;
    try {
      logger({
        timestamp: new Date(now).toISOString(),
        level: "error",
        event: "runtime_log_write_failed",
        runId: activityLogs.run.id,
        code: error?.code ?? "unknown",
      });
    } catch {
      // 출력 채널 오류가 프로세스를 중단하지 않게 한다.
    }
  };
  const runtimeJournal =
    scoped && !developmentMode
      ? createRuntimeJournal(activityLogs.runDirectory, runtimeLogMaxBytes, {
          maxArchives: runtimeLogMaxArchives,
          asyncBatch: true,
          onWriteError: reportRuntimeWriteError,
        })
      : undefined;
  let shuttingDown = false;
  const { log, withRequest, withContext } = createRuntimeLogger({
    runId: activityLogs.run.id,
    ...(runtimeJournal ? { write: runtimeJournal } : {}),
    sink: logger,
    level: logLevel,
    fileLevel: runtimeLogLevel,
    isClosing: () => shuttingDown,
  });
  runtimeLog = log;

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

  if (scoped && developmentMode && activityLogs.runDirectory) {
    try {
      const runsRoot = dirname(activityLogs.runDirectory);
      const currentRunDir = basename(activityLogs.runDirectory);
      for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === currentRunDir) continue;
        const candidate = join(runsRoot, entry.name);
        if (isEmptyStoredRunDirectory(candidate)) {
          try {
            rmSync(candidate, { recursive: true, force: true });
          } catch {
            // 이전 개발 실행 빈 디렉터리 정리 실패는 기동에 영향을 주지 않는다.
          }
        }
      }
    } catch {
      // 실행 디렉터리 점검 실패는 서버 기동에 영향을 주지 않는다.
    }
  }

  if (scoped && !developmentMode && activityLogs.runDirectory) {
    try {
      const retentionDays = Math.max(
        1,
        Number.isSafeInteger(runLogRetentionDays)
          ? runLogRetentionDays
          : Number.parseInt(process.env.RUN_LOG_RETENTION_DAYS ?? "14", 10) ||
              14,
      );
      const runsRoot = dirname(activityLogs.runDirectory);
      const currentRunDir = basename(activityLogs.runDirectory);
      const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
      let expiredRunDirectories = 0;
      for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === currentRunDir) continue;
        const candidate = join(runsRoot, entry.name);
        try {
          if (
            statSync(candidate).mtimeMs < cutoffMs &&
            hasPrunableRunArtifacts(candidate)
          )
            expiredRunDirectories++;
        } catch {
          // 개별 디렉터리 stat 실패는 무시한다.
        }
      }
      if (expiredRunDirectories > 0) {
        log("warn", "old_run_directories_detected", {
          count: expiredRunDirectories,
          retentionDays,
          detail:
            "오래된 실행 로그 디렉터리는 서버 종료 후 prune-telemetry.mjs로 정리할 수 있습니다.",
        });
      }
    } catch {
      // 실행 디렉터리 점검 실패는 서버 기동에 영향을 주지 않는다.
    }
  }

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
        screenShareRequestState: student.screenShare
          ? "active"
          : (student.screenShareRequestState ?? null),
        screenShareOperationId:
          student.screenShare?.id ??
          student.screenShareInvite ??
          student.acceptedScreenShareInvite ??
          null,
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
  let routeAction;
  const STUDENTS_BROADCAST_COALESCE_MS = 50;
  let lastStudentsBroadcastAt = 0;
  let studentsBroadcastTimer = null;
  function flushStudentsBroadcast() {
    studentsBroadcastTimer = null;
    if (shuttingDown) return;
    lastStudentsBroadcastAt = Date.now();
    transport?.emitStudents();
    realtimeSockets?.emitInstructorSignals();
  }
  function broadcastStudents() {
    if (shuttingDown) return;
    const elapsed = Date.now() - lastStudentsBroadcastAt;
    if (!studentsBroadcastTimer && elapsed >= STUDENTS_BROADCAST_COALESCE_MS) {
      flushStudentsBroadcast();
      return;
    }
    if (!studentsBroadcastTimer) {
      studentsBroadcastTimer = setTimeout(
        flushStudentsBroadcast,
        Math.max(1, STUDENTS_BROADCAST_COALESCE_MS - elapsed),
      );
      studentsBroadcastTimer.unref?.();
    }
  }

  const HELP_BROADCAST_COALESCE_MS = 50;
  let lastHelpBroadcastAt = 0;
  let helpBroadcastTimer = null;
  function flushHelpRequestsBroadcast() {
    helpBroadcastTimer = null;
    if (shuttingDown) return;
    lastHelpBroadcastAt = Date.now();
    transport?.emit("help-requests", helpRequests.snapshot());
  }
  function broadcastHelpRequests() {
    if (shuttingDown) return;
    const elapsed = Date.now() - lastHelpBroadcastAt;
    if (!helpBroadcastTimer && elapsed >= HELP_BROADCAST_COALESCE_MS) {
      flushHelpRequestsBroadcast();
      return;
    }
    if (!helpBroadcastTimer) {
      helpBroadcastTimer = setTimeout(
        flushHelpRequestsBroadcast,
        Math.max(1, HELP_BROADCAST_COALESCE_MS - elapsed),
      );
      helpBroadcastTimer.unref?.();
    }
  }

  const ACTIVITY_LOGS_BROADCAST_COALESCE_MS = 100;
  let lastActivityLogsBroadcastAt = 0;
  let activityLogsBroadcastTimer = null;
  function flushActivityLogsBroadcast() {
    activityLogsBroadcastTimer = null;
    if (shuttingDown) return;
    lastActivityLogsBroadcastAt = Date.now();
    transport?.emit("activity-logs-changed", {});
  }
  function broadcastActivityLogs() {
    if (shuttingDown) return;
    const elapsed = Date.now() - lastActivityLogsBroadcastAt;
    if (
      !activityLogsBroadcastTimer &&
      elapsed >= ACTIVITY_LOGS_BROADCAST_COALESCE_MS
    ) {
      flushActivityLogsBroadcast();
      return;
    }
    if (!activityLogsBroadcastTimer) {
      activityLogsBroadcastTimer = setTimeout(
        flushActivityLogsBroadcast,
        Math.max(1, ACTIVITY_LOGS_BROADCAST_COALESCE_MS - elapsed),
      );
      activityLogsBroadcastTimer.unref?.();
    }
  }

  const flushHelpLinks = () =>
    helpRequests.flushLinks(telemetryStore.writePendingHelpLink, (error) =>
      log("error", "telemetry_link_failed", { code: error.code ?? "unknown" }),
    );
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
    } catch (error) {
      pendingFinalizations.set(student.telemetrySessionId, { student, reason });
      log("error", "help_session_finalize_failed", {
        seatId: student.seatId,
        code: error.code ?? "unknown",
      });
    }
  }

  function clearTransientStudentMemory(student) {
    delete student.screenShare;
    clearPendingDiagnosisSnapshots(student);
  }

  function releaseRecovery(
    seatId,
    student,
    reason,
    { explicit = false, broadcast = true } = {},
  ) {
    if (recoverableStudents.get(seatId)?.student !== student) return false;
    if (explicit || student.chromeOwner)
      revokedClients.closeRegistration(student);
    recoverableStudents.delete(seatId);
    clearTransientStudentMemory(student);
    void routeAction?.discardSeat?.(seatId, null);
    finalizeStudent(student, reason);
    if (broadcast) broadcastStudents();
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
      clearTransientStudentMemory(student);
      void routeAction?.discardSeat?.(student.seatId, null);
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
    if (event === "seat-layout" && surveyEnabled) {
      if (
        !scoped ||
        existsSync(join(activityLogs.runDirectory, "survey-seat-layout.json"))
      )
        activityLogs.saveSurveySeatLayout(payload);
      surveyRevision++;
      transport?.emit("survey:changed", { type: "seat-layout-changed" });
      realtimeSockets?.emitInstructorSignals();
    }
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
    maxConcurrentAnalyses,
  });
  const uploadWorkers = createUploadWorkerPool();
  const handleAction = createSessionActions({
    uploadProcessor: uploadWorkers.processUpload,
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
    removeStudent,
    notify,
    wakeStudent: (student) => realtimeSockets?.wake(student),
    screenFrame: (seatId) => transport?.screenFrame(seatId),
  });
  transport = createEventStream({
    onlineQuestions,
    activityLogs,
    seatLayout,
    snapshot,
    helpRequests,
    onEvent: (event, payload, legacyPayload, serializedData) =>
      realtimeSockets?.emit(event, payload, legacyPayload, serializedData),
    hasLegacyListeners: () => realtimeSockets?.hasLegacyDashboards() ?? false,
    beforeSnapshot: () => {
      if (studentsBroadcastTimer) {
        clearTimeout(studentsBroadcastTimer);
        flushStudentsBroadcast();
      }
      if (helpBroadcastTimer) {
        clearTimeout(helpBroadcastTimer);
        flushHelpRequestsBroadcast();
      }
      if (activityLogsBroadcastTimer) {
        clearTimeout(activityLogsBroadcastTimer);
        flushActivityLogsBroadcast();
      }
    },
  });
  let reports;
  realtimeSockets = createRealtimeSockets({
    students,
    revokedClients,
    runId: activityLogs.run.id,
    dashboardAccessCode,
    instructorSignals,
    allowExternalHttp,
    transport,
    routeAction: (...args) => routeAction(...args),
    adaptiveHeartbeat: sessionTimeoutMs >= 35_000,
    localOnly: developmentMode,
    onDashboardCountChange: (count) => reports?.setActive(count > 0),
    log,
    withContext,
  });
  function onDetach(student, options) {
    realtimeSockets?.closeEditor(student);
    detachEditor(student, options);
    realtimeSockets?.wake(student);
    agentTools.cancel(student);
    if (student.screenShare?.channel !== "chrome")
      notify("screen:ended", { seatId: student.seatId });
    notify("work:changed", { seatId: student.seatId });
    broadcastStudents();
  }
  const surveyCourse = resolveSurveyCourse(lectureSettings.get().lectureName);
  routeAction = createActionRoutes({
    uploadProcessor: uploadWorkers.processUpload,
    lectureSettings,
    developmentMode,
    studentAccessCode,
    revokedClients,
    agentTools,
    onlineQuestions,
    students,
    recoverableStudents,
    releaseRecovery,
    broadcastStudents,
    broadcastInstructorSignals: () => realtimeSockets?.emitInstructorSignals(),
    wakeStudent: (student) => realtimeSockets?.wake(student),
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
  reports = createReportsHandler({
    ...(reportPort !== undefined ? { port: reportPort } : {}),
    onChange: (payload) => transport.emit("reports:changed", payload),
  });
  const survey = surveyEnabled
    ? createSurveyHandler({
        database: surveyDatabase,
        currentRun: activityLogs.run,
        listRuns: activityLogs.listRuns,
        getSeatRoster: (runId, knownRuns) =>
          runId === activityLogs.run.id
            ? seatLayout.snapshot().seatPositions.map(({ id, seatNumber }) => ({
                seatId: id,
                seatNumber,
              }))
            : activityLogs.surveySeatRoster(runId, knownRuns),
        onError: (error, { statusCode }) =>
          log("error", "survey_request_failed", {
            code: error?.code ?? "SURVEY_FAILED",
            errorType: error?.name ?? "Error",
            statusCode,
          }),
        onEvent: (event) => {
          if (event.type === "submitted") {
            realtimeSockets?.notifySurveyCompleted(event);
            if (!event.duplicate) {
              if (
                scoped &&
                developmentMode &&
                !existsSync(
                  join(activityLogs.runDirectory, "survey-seat-layout.json"),
                )
              )
                activityLogs.saveSurveySeatLayout(seatLayout.snapshot());
              surveyRevision++;
              realtimeSockets?.emitInstructorSignals();
              transport.emit("survey:changed", {
                type: event.type,
                kind: event.kind,
                course: event.course,
              });
              if (event.kind === "survey") reports.wake();
            }
          } else {
            transport.emit("survey:changed", {
              type: event.type,
              kind: event.kind,
              course: event.course,
            });
          }
        },
      })
    : null;
  const handouts = createHandoutsHandler({
    ...(reportPort !== undefined ? { port: reportPort } : {}),
    ...(handoutCacheMaxBytes !== undefined
      ? { maxTotalBytes: handoutCacheMaxBytes }
      : {}),
    onError: (error, { statusCode }) =>
      log("warn", "handout_prepare_failed", {
        code: error?.code ?? "HANDOUT_FAILED",
        errorType: error?.name ?? "Error",
        statusCode,
      }),
  });
  const dispatch = async (request, response) => {
    if (shuttingDown) {
      response.setHeader("Connection", "close");
      return sendJson(response, 503, {
        error: "Server is shutting down",
        code: "SERVER_CLOSING",
      });
    }
    try {
      const mode = connectionMode(request, allowExternalHttp);
      if (!mode)
        return sendJson(response, 403, {
          error: "External HTTPS required",
          code: "EXTERNAL_HTTPS_REQUIRED",
        });
      // 상시 실행 중인 Named Tunnel을 통해 개발 서버가 공개되지 않도록 차단한다.
      if (developmentMode && mode !== "main")
        return sendJson(response, 403, {
          error: "Local development only",
          code: "LOCAL_DEVELOPMENT_ONLY",
        });
      const requestUrl = new URL(request.url, "http://localhost");
      const path = requestUrl.pathname;
      if (path.startsWith("/api/instructor/"))
        return await instructorSignals.handle(request, response, path, mode);
      // 로컬 개발 전용 기능: 현재 실행의 편집기 티켓으로만 VS Code 실행 허용.
      if (
        developmentMode &&
        developmentLaunch &&
        path === "/dashboard/dev-editor"
      ) {
        if (request.method === "POST") {
          let identity;
          try {
            identity = JSON.parse(
              (await readBinary(request, 4096)).toString("utf8"),
            );
            const student = students.get(identity?.seatId);
            if (
              identity?.serverUrl !== "http://127.0.0.1:3000" ||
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
          if (request.headers.authorization !== `Bearer ${identity.ticket}`)
            return sendJson(response, 403, {
              error: "Development launch rejected",
              code: "DEVELOPMENT_LAUNCH_REJECTED",
            });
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
          code: "DEVELOPMENT_LAUNCH_REJECTED",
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
          return sendJson(response, 403, {
            error: "Dashboard disabled",
            code: "DASHBOARD_DISABLED",
          });
        return await loginRemoteDashboard(
          request,
          response,
          dashboardAccessCode,
          mode,
          log,
        );
      }
      if (dashboardApi || dashboardPage || surveyAdmin) {
        if (mode === "main" && !isLocalDashboardRequest(request))
          return sendJson(response, 403, {
            error: "Local dashboard only",
            code: "LOCAL_DASHBOARD_ONLY",
          });
        if (mode !== "main") {
          if (!dashboardAccessCode)
            return sendJson(response, 403, {
              error: "Dashboard disabled",
              code: "DASHBOARD_DISABLED",
            });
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
        if (path === REPORTS_PATH || path.startsWith(`${REPORTS_PATH}/`))
          return await reports(request, response, path);
        if (dashboardPage) {
          if (dashboardDevelopmentUrl) {
            response.writeHead(302, { Location: dashboardDevelopmentUrl });
            return response.end();
          }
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
      } else if (
        path === HANDOUTS_PATH ||
        path.startsWith(`${HANDOUTS_PATH}/`)
      ) {
        // 강의 후 설문을 제출한 수강생에게 추가 자료를 전달한다.
        return await handouts(request, response, path, mode);
      } else if (path !== "/api/health" && !path.startsWith("/api/student/")) {
        return sendJson(response, 404, { error: "Not found" });
      }
      if (dashboardApi) {
        if (path === "/api/dashboard/snapshot" && request.method === "GET") {
          const query = requestUrl.searchParams;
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
          const query = requestUrl.searchParams;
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
          if (
            active &&
            String(request.headers.accept ?? "")
              .toLowerCase()
              .includes("image/jpeg")
          ) {
            response.writeHead(200, {
              "Content-Type": "image/jpeg",
              "Content-Length": share.frame.length,
              "X-LCT-Frame-Version": version,
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            });
            return response.end(share.frame);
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
      if (shuttingDown && response.destroyed) return;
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
  server.runId = activityLogs.run.id;
  server.shutdownFailed = false;
  // 한 리소스의 정리 실패로 다음 리소스와 저장 로그의 정리가 중단되지 않도록 한다.
  function shutdownStep(stage, cleanup) {
    try {
      return cleanup();
    } catch (error) {
      server.shutdownFailed = true;
      log("error", "server_shutdown_cleanup_failed", {
        stage,
        code: error?.code ?? "SHUTDOWN_CLEANUP_FAILED",
        errorType: error?.name ?? "Error",
      });
    }
  }
  let closeStreamsPromise = null;
  server.closeEventStreams = (options) => {
    if (shuttingDown) return closeStreamsPromise ?? Promise.resolve();
    shuttingDown = true;
    clearTimeout(studentsBroadcastTimer);
    studentsBroadcastTimer = null;
    clearTimeout(helpBroadcastTimer);
    helpBroadcastTimer = null;
    clearTimeout(activityLogsBroadcastTimer);
    activityLogsBroadcastTimer = null;
    clearInterval(cleanupTimer);
    shutdownStep("reports", () => reports.close());
    shutdownStep("handouts", () => handouts.close?.());
    shutdownStep("requestHandler", () => requestHandler.close());
    for (const student of students.values())
      shutdownStep("agentTools", () => agentTools.cancel(student));
    const socketsClosed = shutdownStep("realtimeSockets", () =>
      realtimeSockets.close(options),
    );
    shutdownStep("transport", () => transport.close());
    closeStreamsPromise = Promise.resolve(socketsClosed);
    return closeStreamsPromise;
  };
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    requestHandler.prune();
    for (const { student, reason } of pendingFinalizations.values())
      finalizeStudent(student, reason);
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
      } else if (
        student.screenShare?.frame &&
        now -
          (student.screenShare.frameUpdatedAt ??
            student.screenShare.updatedAt ??
            0) >
          15000
      ) {
        student.screenShare.frame = null;
      }
    }
    if (studentsChanged) broadcastStudents();
    let recoveryReleased = false;
    for (const [seatId, entry] of recoverableStudents) {
      if (entry.expiresAt <= now || !seatLayout.numberFor(seatId)) {
        if (
          releaseRecovery(seatId, entry.student, "재접속 대기 시간 만료", {
            broadcast: false,
          })
        ) {
          recoveryReleased = true;
        }
      }
    }
    if (recoveryReleased) broadcastStudents();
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
  server.once("close", () => {
    server.closeEventStreams();
    clearInterval(cleanupTimer);
    shutdownStep("attachments", () => attachments.clear());
    shutdownStep("activityLogs.flush", () =>
      activityLogs.flushPending({ force: true }),
    );
    shutdownStep("activityLogs.close", () => activityLogs.close?.());
    shutdownStep("helpRequests", () => helpRequests.close?.());
    pendingFinalizations.clear();
    recoverableStudents.clear();
    students.clear();
    shutdownStep("analysisTokenWorkers", closeAnalysisTokenWorkers);
    shutdownStep("uploadWorkers", () => uploadWorkers.close());
    shutdownStep("survey", () => survey?.close?.());
    shutdownStep("errorAnalyzer", () => errorAnalyzer.close?.());
    shutdownStep("routeAction", () => routeAction.close());
    shutdownStep("telemetryStore", () => telemetryStore.close());
    if (developmentMode && scoped && activityLogs.runDirectory) {
      shutdownStep("developmentRunDirectory", () =>
        cleanupEmptyDevelopmentRunDirectory(
          activityLogs.runDirectory,
          activityLogs,
          helpRequests,
        ),
      );
    }
    shutdownStep("journalWorkers", closeJournalWorkers);
    log(
      server.shutdownFailed ? "warn" : "info",
      server.shutdownFailed ? "server_shutdown_incomplete" : "server_stopped",
    );
    shutdownStep("runtimeJournal", () => runtimeJournal?.flushSync?.());
  });
  return server;
}
