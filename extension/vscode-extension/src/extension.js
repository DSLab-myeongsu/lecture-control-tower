const {
  actions: realtimeActions,
  requestRealtime,
  isServerShutdownClose,
} = require("./network/realtimeRpc");
const vscode = require("vscode");
const { formatExtensionOutputLine } = require("./logging/extensionOutput.cjs");
const {
  createPowerShellIntegration,
} = require("./capture/powerShellIntegration");
// 온라인 좌석은 전화번호 끝 4자리이다. 0000은 10000, 1234-2는 201234로 전달된다.
const seatText = ({ attendanceMode, seatNumber }) =>
  attendanceMode === "online"
    ? `온라인 ${String(seatNumber % 10000).padStart(4, "0")}${seatNumber > 100000 ? `-${Math.floor(seatNumber / 100000)}` : ""}번`
    : `${seatNumber}번`;
let powerShellIntegration;
const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  watchFile,
  unwatchFile,
} = require("node:fs");
const { basename, join } = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");
const {
  requestJson,
  fetchEnvironment,
  describeNetworkError,
} = require("./network/httpClient");
const { runAgentTool } = require("./network/agentToolRunner");
let activeSession = null;
let statusBar;
let connecting = false;
let disconnectTask;
const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_PENDING_LOG_ENTRIES = 500;
const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024;
const MAX_LOG_FILES = 20;
let activeLogLevel = "info";
const EXTENSION_LOG_FILE_PATTERN =
  /^extension-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[a-f0-9-]{36}\.jsonl?$/i;

let logChannel;
let logDirectory;
let logFilePath;
let logFileBytes = 0;
let storagePath;
let secretStorage;
const SESSION_STORAGE_KEY = "lectureControl.editorSession";
let pendingLogEntries = [];
let logWriteTimer;
let logWriteQueue = Promise.resolve();
let startupConnection = Promise.resolve();
let developmentLaunchTimer;
let sessionResumeTimer;
let nextIdleResumeCheckAt = 0;
let handoffFallbackTimer;
let cancelPendingHandoff;
let windowRegistryTimer;
let shuttingDown = false;
let workspaceChangeTask;
const {
  PRODUCTION_SERVER,
  isServerProjectWorkspace,
  isWorkspaceShareable,
  isPracticeWorkspace,
  writeDevelopmentLaunch,
  isServerWindow,
  takeDevelopmentLaunch,
  readLocalServerRuntime,
  readLocalServerRuntimeMarker,
  readLocalServerProjectRoot,
  registerWindow,
  unregisterWindow,
  listEligibleWindows,
  writeTargetedLaunch,
  takeTargetedLaunch,
  writeWindowLaunch,
  takeWindowLaunch,
  openNewVscodeWindow,
} = require("./network/developmentWorkspace");
// 한 VS Code 확장 호스트의 실행 수명에만 유효한 식별자.
const extensionHostId = randomUUID();
const {
  refreshProcessTable,
  processIdentity,
  sameProcess,
  isProcessIdle,
} = require("./network/processIdentity");
let windowProcessTable = new Map();
let observedRuntimeRunId;
const terminalProcesses = new WeakMap();
let terminalRefreshTask;
let windowWasExcluded = false;

function networkErrorCode(error) {
  return (
    error?.code ??
    error?.cause?.code ??
    error?.cause?.errors?.[0]?.code ??
    error?.description?.code ??
    error?.description?.cause?.code ??
    error?.name ??
    "unknown"
  );
}

function createLogFilePath(directory) {
  return join(
    directory,
    `extension-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}.jsonl`,
  );
}

function selectExpiredLogFiles(names, maxFiles) {
  return names
    .filter((name) => EXTENSION_LOG_FILE_PATTERN.test(name))
    .sort((first, second) => second.localeCompare(first))
    .slice(Math.max(0, maxFiles));
}

const MAX_LOG_AGE_MS = 14 * 24 * 60 * 60 * 1000;

function collectLogPrunePlan(entries, maxFiles, maxAgeMs) {
  const names = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const toRemove = new Set(selectExpiredLogFiles(names, maxFiles));
  const remaining = names.filter(
    (name) => !toRemove.has(name) && EXTENSION_LOG_FILE_PATTERN.test(name),
  );
  return { toRemove, remaining, cutoff: Date.now() - maxAgeMs };
}

function pruneLogFilesSync(
  directory,
  maxFiles = MAX_LOG_FILES - 1,
  maxAgeMs = MAX_LOG_AGE_MS,
) {
  try {
    const entries = readdirSync(directory, { withFileTypes: true });
    const { toRemove, remaining, cutoff } = collectLogPrunePlan(
      entries,
      maxFiles,
      maxAgeMs,
    );
    for (const name of remaining) {
      try {
        if (statSync(join(directory, name)).mtimeMs < cutoff)
          toRemove.add(name);
      } catch {
        /* 개별 파일 stat 실패는 무시한다. */
      }
    }
    for (const name of toRemove) {
      rmSync(join(directory, name), { force: true });
    }
  } catch {
    /* 오래된 진단 로그 정리 실패는 연결 기능에 영향을 주지 않는다. */
  }
}

async function pruneLogFilesAsync(
  fs,
  directory,
  maxFiles = MAX_LOG_FILES - 1,
  maxAgeMs = MAX_LOG_AGE_MS,
) {
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const { toRemove, remaining, cutoff } = collectLogPrunePlan(
      entries,
      maxFiles,
      maxAgeMs,
    );
    for (const name of remaining) {
      try {
        const info = await fs.stat(join(directory, name));
        if (info.mtimeMs < cutoff) toRemove.add(name);
      } catch {
        /* 개별 파일 stat 실패는 무시한다. */
      }
    }
    for (const name of toRemove) {
      await fs.rm(join(directory, name), { force: true });
    }
  } catch {
    /* 오래된 진단 로그 정리 실패는 연결 기능에 영향을 주지 않는다. */
  }
}

const SENSITIVE_LOG_KEY_PATTERN =
  /(?:token|ticket|accesscode|password|secret|authorization|api[_-]?key|cookie)/i;

function redactSensitiveText(value, seen = new WeakSet()) {
  if (typeof value === "string") {
    return value
      .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
      .replace(
        /([?&](?:token|accessCode|code|ticket|identity|password|secret|authorization|apikey|api_key|api-key|cookie)=)[^&#\s]+/gi,
        "$1[REDACTED]",
      );
  }
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveText(item, seen));
  }
  const redacted = {};
  for (const [key, entry] of Object.entries(value)) {
    redacted[key] = SENSITIVE_LOG_KEY_PATTERN.test(key)
      ? "[REDACTED]"
      : redactSensitiveText(entry, seen);
  }
  return redacted;
}

function resolveExtensionLogLevel(isDevelopmentHost) {
  const configured = String(process.env.LCT_LOG_LEVEL ?? "")
    .trim()
    .toLowerCase();
  if (Object.hasOwn(LOG_LEVELS, configured)) return configured;
  return isDevelopmentHost ? "debug" : "info";
}

function log(level, event, error, details = {}) {
  const normalizedLevel = Object.hasOwn(LOG_LEVELS, level) ? level : "info";
  if (
    LOG_LEVELS[normalizedLevel] <
    (LOG_LEVELS[activeLogLevel] ?? LOG_LEVELS.info)
  )
    return;
  const safeDetails =
    details && typeof details === "object" && !Array.isArray(details)
      ? redactSensitiveText(details)
      : {};
  const entry = {
    timestamp: new Date().toISOString(),
    level: normalizedLevel,
    event,
    ...safeDetails,
    ...(error
      ? {
          errorType: error.name,
          errorCode: networkErrorCode(error),
          errorMessage: redactSensitiveText(error.message),
          ...(error.diagnostic
            ? { diagnostic: redactSensitiveText(error.diagnostic) }
            : {}),
          ...(describeNetworkError && !error.diagnostic?.errorChain
            ? { errorChain: redactSensitiveText(describeNetworkError(error)) }
            : {}),
          ...(Number.isInteger(error.status)
            ? { statusCode: error.status }
            : {}),
        }
      : {}),
  };
  logChannel?.appendLine(formatExtensionOutputLine(entry));
  if (!logFilePath) return;
  if (pendingLogEntries.length >= MAX_PENDING_LOG_ENTRIES) {
    pendingLogEntries.splice(
      0,
      pendingLogEntries.length - MAX_PENDING_LOG_ENTRIES + 1,
    );
  }
  pendingLogEntries.push(entry);
  if (!logWriteTimer)
    logWriteTimer = setTimeout(() => {
      logWriteTimer = undefined;
      void flushLog();
    }, 100);
}

function flushLog() {
  if (!logFilePath || !pendingLogEntries.length) return logWriteQueue;
  const batch = pendingLogEntries.splice(0);
  const directory = logDirectory;
  // 디스크 쓰기와 로테이션이 저장과 커널 이벤트를 동기적으로 막지 않도록 JSONL로 배치 추가한다.
  logWriteQueue = logWriteQueue.then(async () => {
    const fs = require("node:fs/promises");
    const serialized = batch
      .map((entry) => `${JSON.stringify(entry)}\n`)
      .join("");
    const byteLength = Buffer.byteLength(serialized, "utf8");
    try {
      if (
        directory &&
        logFileBytes > 0 &&
        logFileBytes + byteLength > MAX_LOG_FILE_BYTES
      ) {
        logFilePath = createLogFilePath(directory);
        logFileBytes = 0;
        await pruneLogFilesAsync(fs, directory, MAX_LOG_FILES - 1);
      }
      // 진단용 확장 로그는 배치 단위 fsync를 생략해 디스크 I/O 부담을 줄인다.
      await fs.appendFile(logFilePath, serialized, {
        mode: 0o600,
        flush: false,
      });
      logFileBytes += byteLength;
    } catch {
      logChannel?.appendLine(
        formatExtensionOutputLine({
          timestamp: new Date().toISOString(),
          level: "warn",
          event: "extension_log_write_failed",
        }),
      );
    }
  });
  return logWriteQueue;
}

const {
  FALLBACK_HEARTBEAT_MS,
  REALTIME_IDLE_TIMEOUT_MS,
  heartbeatDelay,
  realtimeRetryDelay,
} = require("./network/realtimeTiming");
const transientStatuses = new Set([
  408, 425, 429, 500, 502, 503, 504, 522, 524, 530,
]);
const permanentNetworkCodes = new Set([
  "FETCH_UNAVAILABLE",
  "TLS_VERIFICATION_DISABLED",
  "RESPONSE_TOO_LARGE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
]);
const isTransient = (error) =>
  error.status
    ? transientStatuses.has(error.status)
    : !permanentNetworkCodes.has(networkErrorCode(error));
const sessionRejected = (error) =>
  [401, 403, 404, 409, 410].includes(error.status) &&
  [
    "SESSION_AUTH_REQUIRED",
    "SESSION_AUTH_FAILED",
    "SESSION_REVOKED",
    "SERVER_RUN_CHANGED",
    "REGISTRATION_RETIRED",
    "SESSION_NOT_FOUND",
    "SESSION_CHANGED",
    "LOCAL_DEVELOPMENT_ONLY",
    "HOST_ALREADY_ACTIVE",
  ].includes(error.code);
// 연결 복원은 서버가 세션 종료를 확인할 때까지 반복한다. TLS 검증 정책은 변경하지 않는다.
const isResumeRetryable = (error) => !sessionRejected(error);

function isExplicitServerShutdownError(error) {
  if (!error) return false;
  return (
    error.serverShutdown === true ||
    error.code === "SERVER_SHUTDOWN" ||
    error.code === "SERVER_CLOSING"
  );
}

function isExpectedServerShutdownError(session, error) {
  if (!error) return false;
  if (isExplicitServerShutdownError(error)) return true;
  if (session?.serverShutdown !== true) return false;
  return !sessionRejected(error) && isTransient(error);
}

function markServerShutdown(session) {
  if (!session) return;
  session.serverShutdown = true;
  if (!session.serverShutdownLogged) {
    session.serverShutdownLogged = true;
    log("info", "server_shutdown_detected");
  }
}

function retryDelay(attempt, retryAfter) {
  const base = Math.min(30000, 1000 * 2 ** Math.min(attempt, 5));
  const seconds = Number(retryAfter);
  const requested =
    retryAfter == null
      ? 0
      : Number.isFinite(seconds)
        ? seconds * 1000
        : Math.max(0, Date.parse(retryAfter) - Date.now()) || 0;
  return Math.max(
    base / 2 + (Math.random() * base) / 2,
    Math.min(requested, 300000),
  );
}

async function sendRequest(session, action, extra = {}, options = {}) {
  if (action !== "suspend" && action !== "heartbeat" && !session.ready)
    throw Object.assign(Error("서버 재연결 대기 중"), {
      code: "SESSION_DISCONNECTED",
    });
  const body = { seatId: session.seatId, clientId: session.clientId, ...extra };
  if (Buffer.isBuffer(body.frame)) body.frame = body.frame.toString("base64");
  const id = randomUUID();
  const binaryChunk =
    action === "work:chunk" &&
    session.binaryChunks &&
    Buffer.isBuffer(body.data);
  const headers = {
    "Content-Type": binaryChunk
      ? "application/octet-stream"
      : "application/json",
  };
  Object.assign(headers, {
    Authorization: `Bearer ${session.sessionToken}`,
    "X-LCT-Seat-Id": session.seatId,
    "X-LCT-Client-Id": session.clientId,
    "X-LCT-Run-Id": session.runId,
  });
  if (session.extensionHostId)
    headers["X-LCT-Host-Id"] = session.extensionHostId;
  if (binaryChunk)
    Object.assign(headers, {
      "X-LCT-Action-Id": id,
      "X-LCT-Upload-Id": body.uploadId,
      "X-LCT-Offset": String(body.offset),
      "X-LCT-Total-Bytes": String(body.totalBytes),
    });
  else if (Buffer.isBuffer(body.data)) body.data = body.data.toString("base64");
  const payload = binaryChunk
    ? body.data
    : JSON.stringify({
        id,
        clientId: session.clientId,
        runId: session.runId,
        body,
      });
  if (Buffer.byteLength(payload) > 64 * 1024 * 1024)
    throw Object.assign(Error("HTTP 요청 크기 한도 초과"), { status: 413 });
  const timeoutMs = ["work:sync", "work:chunk"].includes(action)
    ? 90000
    : action === "heartbeat"
      ? 5000
      : action === "screen-share/frame"
        ? 8000
        : 10000;
  const attempts = Math.min(
    options.maxAttempts ?? 3,
    ["heartbeat", "screen-share/frame", "suspend"].includes(action) ? 1 : 3,
  );
  const signal =
    options.signal ??
    (["work:sync", "work:chunk"].includes(action)
      ? session.workAbort?.signal
      : undefined);
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      signal?.throwIfAborted();
      if (options.canSend && !options.canSend())
        throw Object.assign(Error("Session or sharing state changed"), {
          code: "SESSION_DISCONNECTED",
        });
      const remainingMs = options.remainingMs?.() ?? Infinity;
      if (remainingMs <= 0)
        throw Object.assign(Error("Request deadline expired"), {
          code: "ETIMEDOUT",
        });
      const socket = session.realtimeSocket;
      const httpRequest = () => {
        signal?.throwIfAborted();
        if (options.canSend && !options.canSend())
          throw Object.assign(Error("Session or sharing state changed"), {
            code: "SESSION_DISCONNECTED",
          });
        const httpRemainingMs = options.remainingMs?.() ?? Infinity;
        if (httpRemainingMs <= 0)
          throw Object.assign(Error("Request deadline expired"), {
            code: "ETIMEDOUT",
          });
        return requestJson(`${session.serverUrl}/api/student/${action}`, {
          method: "POST",
          headers,
          body: payload,
          timeoutMs: Math.min(
            timeoutMs,
            options.timeoutMs ?? Infinity,
            httpRemainingMs,
          ),
          signal,
        });
      };
      const useRealtime =
        socket?.readyState === 1 &&
        session.realtimeRpc &&
        realtimeActions.has(action) &&
        Buffer.byteLength(payload) <= 2 * 1024 * 1024;
      let response;
      if (useRealtime) {
        try {
          response = await requestRealtime(
            socket,
            action,
            payload,
            Math.min(timeoutMs, options.timeoutMs ?? Infinity, remainingMs),
            signal,
          );
        } catch (realtimeError) {
          if (signal?.aborted) throw realtimeError;
          if (session.realtimeSocket === socket) {
            stopRealtimeSocket(session);
            session.realtimeFailures = (session.realtimeFailures ?? 0) + 1;
            session.realtimeRetryAt =
              Date.now() + realtimeRetryDelay(session.realtimeFailures);
          }
          if (action === "heartbeat") {
            if (isExpectedServerShutdownError(session, realtimeError)) {
              realtimeError.transport = "websocket";
              throw realtimeError;
            }
            log("warn", "realtime_request_failed", realtimeError, {
              action,
              fallback: "http",
            });
            response = await httpRequest();
          } else {
            realtimeError.transport = "websocket";
            throw realtimeError;
          }
        }
      } else {
        response = await httpRequest();
      }
      // 서버가 응답 크기 초과를 명시한 경우 같은 업무 ID로 HTTP 응답을 조회한다.
      if (response.httpRequired) response = await httpRequest();
      let data;
      try {
        data = await response.json();
      } catch (error) {
        if (response.ok) throw error;
      }
      if (!response.ok)
        throw Object.assign(
          new Error(data?.error ?? `서버 응답: ${response.status}`),
          {
            status: response.status,
            retryAfter: response.retryAfter,
            code: typeof data?.code === "string" ? data.code : undefined,
            diagnostic: response.diagnostic,
          },
        );
      return data;
    } catch (error) {
      const expectedShutdown = isExpectedServerShutdownError(session, error);
      if (isExplicitServerShutdownError(error)) markServerShutdown(session);
      log(
        expectedShutdown ? "debug" : "warn",
        error?.transport === "websocket"
          ? "realtime_request_failed"
          : "http_request_failed",
        error,
        {
          action,
          attempt: attempt + 1,
        },
      );
      if (
        signal?.aborted ||
        attempt === attempts - 1 ||
        expectedShutdown ||
        !isTransient(error) ||
        !session.ready
      )
        throw error;
      const delay = retryDelay(attempt, error.retryAfter);
      if (delay >= (options.remainingMs?.() ?? Infinity)) throw error;
      await sleep(delay, undefined, { signal });
      if (!session.ready || activeSession !== session)
        throw Object.assign(Error("서버 재연결 대기 중"), {
          code: "SESSION_DISCONNECTED",
        });
    }
  }
}

// 실시간 업무는 WebSocket을 우선하고 연결 장애 시 HTTP를 사용한다.
function stopRealtimeSocket(session) {
  const socket = session.realtimeSocket;
  session.realtimeSocket = null;
  session.adaptiveHeartbeat = false;
  session.realtimeRpc = false;
  clearTimeout(session.realtimeIdleTimer);
  if (!socket) return;
  socket.removeAllListeners?.();
  socket.on?.("error", () => {});
  if (typeof socket.close === "function" && socket.readyState === 1) {
    try {
      socket.close(1000, "Client disconnecting");
      return;
    } catch {
      /* 정상 종료에 실패하면 즉시 정리한다. */
    }
  }
  socket.terminate?.();
}

function ensureRealtimeSocket(session) {
  if (session.realtimeSocket || Date.now() < (session.realtimeRetryAt ?? 0))
    return;
  let WebSocket;
  try {
    WebSocket = require("ws");
  } catch {
    return;
  }
  if (typeof WebSocket !== "function") return;
  const url = new URL("/api/student/socket", session.serverUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url, {
    handshakeTimeout: 5000,
    maxPayload: 4 * 1024 * 1024,
    followRedirects: false,
    rejectUnauthorized: true,
    headers: {
      Authorization: `Bearer ${session.sessionToken}`,
      "X-LCT-Seat-Id": session.seatId,
      "X-LCT-Client-Id": session.clientId,
      "X-LCT-Run-Id": session.runId,
      "X-LCT-Host-Id": session.extensionHostId,
    },
  });
  session.realtimeSocket = socket;
  const isCurrent = () =>
    activeSession === session && session.realtimeSocket === socket;
  const resetIdleTimer = () => {
    if (!isCurrent()) return;
    clearTimeout(session.realtimeIdleTimer);
    session.realtimeIdleTimer = setTimeout(() => {
      if (isCurrent()) socket.terminate();
    }, REALTIME_IDLE_TIMEOUT_MS);
  };
  socket.on("open", resetIdleTimer);
  socket.on("ping", resetIdleTimer);
  socket.on("error", () => socket.terminate());
  socket.on("close", (code, reason) => {
    if (!isCurrent()) return;
    const serverShutdown = isServerShutdownClose(code, reason);
    stopRealtimeSocket(session);
    session.realtimeFailures = (session.realtimeFailures ?? 0) + 1;
    session.realtimeRetryAt =
      Date.now() + realtimeRetryDelay(session.realtimeFailures);
    if (serverShutdown) {
      markServerShutdown(session);
      session.ready = false;
      session.reconnecting = true;
      for (const operation of session.agentToolOperations?.values() ?? [])
        operation.controller.abort();
      updateStatus("재연결 대기");
      scheduleHeartbeat(session);
      return;
    }
    if (session.ready) requestHeartbeat(session, Math.random() * 1000);
  });
  socket.on("message", (bytes) => {
    if (!isCurrent() || !session.ready) return;
    let message;
    try {
      message = JSON.parse(bytes.toString());
    } catch {
      return;
    }
    if (message.event !== "wake") return;
    if (message.rpc === true) session.realtimeRpc = true;
    resetIdleTimer();
    session.realtimeFailures = 0;
    // 서버가 조교 요청 알림을 지원한다고 명시한 경우에만 주기를 완화한다.
    if (message.adaptiveHeartbeat === true) session.adaptiveHeartbeat = true;
    requestHeartbeat(session, 0);
  });
}

// 이미 예약된 요청을 앞당기되 진행 중인 heartbeat와 중복 실행하지 않는다.
function requestHeartbeat(session, delay) {
  if (activeSession !== session || !session.ready) return;
  if (session.heartbeatPromise) {
    session.heartbeatRequestedDelay = Math.min(
      session.heartbeatRequestedDelay ?? Infinity,
      delay,
    );
    return;
  }
  if (session.heartbeatTimer && session.heartbeatDueAt <= Date.now() + delay)
    return;
  scheduleHeartbeat(session, delay);
}

function scheduleHeartbeat(session, delay) {
  if (activeSession !== session || session.heartbeatPromise) return;
  const nextDelay =
    delay ??
    (session.reconnecting
      ? retryDelay(session.heartbeatFailures ?? 0)
      : heartbeatDelay(
          session.adaptiveHeartbeat === true && !session.heartbeatFailures,
        ));
  clearTimeout(session.heartbeatTimer);
  session.heartbeatDueAt = Date.now() + nextDelay;
  session.heartbeatTimer = setTimeout(() => {
    session.heartbeatTimer = null;
    // 콜백이 동기적으로 새 요청을 예약하더라도 실행 중인 요청을 인식하도록 한다.
    session.heartbeatPromise = Promise.resolve()
      .then(() => heartbeat(session))
      .finally(() => {
        session.heartbeatPromise = null;
        const requestedDelay = session.heartbeatRequestedDelay;
        session.heartbeatRequestedDelay = undefined;
        scheduleHeartbeat(
          session,
          session.reconnecting ? undefined : requestedDelay,
        );
      });
  }, nextDelay);
}

async function heartbeat(session) {
  if (activeSession !== session) return;
  try {
    if (!session.serverShutdown) ensureRealtimeSocket(session);
    const heartbeatStartedAt = performance.now();
    const collector = session.workSnapshots;
    const workspaceReady =
      hasShareableWorkspace() && collector?.canCaptureHelp() === true;
    if (!workspaceReady) session.workspaceAdvertised = false;
    const telemetry =
      session.heartbeatTelemetry && workspaceReady
        ? collector?.pendingSummary()
        : undefined;
    const state = await sendRequest(session, "heartbeat", {
      acknowledgedPing: session.acknowledgedPing,
      workSharingAllowed: workspaceReady && session.workSharingAllowed === true,
      helpCaptureReady:
        workspaceReady &&
        session.workSharingAllowed === true &&
        collector?.canCaptureHelp() === true,
      telemetry,
    });
    if (activeSession !== session) return;
    // 서버가 현재 작업 공유 상태를 확인한 뒤에만 첫 스냅샷을 전송한다.
    const wasAdvertised = session.workspaceAdvertised;
    session.workspaceAdvertised =
      workspaceReady &&
      session.workSharingAllowed === true &&
      session.workSnapshots === collector &&
      hasShareableWorkspace();
    if (session.workspaceAdvertised && !wasAdvertised)
      queueFlush(session, true);
    const wasServerShutdown = session.serverShutdown === true;
    session.serverShutdown = false;
    session.serverShutdownLogged = false;
    if (wasServerShutdown) {
      session.realtimeFailures = 0;
      session.realtimeRetryAt = 0;
      ensureRealtimeSocket(session);
    }
    if (!session.ready) {
      session.ready = true;
      session.reconnecting = false;
      log("info", "connection_restored");
      queueFlush(session, true);
    }
    if (
      telemetry &&
      state.telemetryAccepted === true &&
      session.workSnapshots === collector
    )
      collector.acknowledgeSummary(telemetry);
    session.heartbeatFailures = 0;
    if (activeSession === session) {
      applyStudentState(session, state);
      require("./network/helpCapture").captureHelpRequest(session, state, log);
    }
    if (activeSession === session) {
      // 최신 heartbeat가 취소되거나 만료된 작업을 대체한다.
      const jobs =
        state.agentToolBatch ?? (state.agentTool ? [state.agentTool] : []);
      for (const operation of session.agentToolOperations?.values() ?? [])
        if (!jobs.some((job) => job.id === operation.id))
          operation.controller.abort();
      // 서버의 작업 예산을 초과하지 않도록 왕복 시간을 차감한다.
      for (const job of jobs)
        void serveAgentTool(session, {
          ...job,
          remainingMs:
            job.remainingMs - (performance.now() - heartbeatStartedAt),
        });
    }
  } catch (error) {
    if (activeSession !== session) return;
    session.heartbeatFailures = (session.heartbeatFailures ?? 0) + 1;
    const expectedShutdown = isExpectedServerShutdownError(session, error);
    if (expectedShutdown) markServerShutdown(session);
    log(expectedShutdown ? "debug" : "warn", "heartbeat_failed", error);
    if (
      !expectedShutdown &&
      session.ready &&
      session.heartbeatFailures < 3 &&
      error.status !== 404 &&
      error.status !== 409 &&
      isResumeRetryable(error)
    )
      return;
    if (error.status === 403 && error.code === "SESSION_AUTH_FAILED") {
      // 편집기 heartbeat 만료와 Chrome 동의 철회를 서버의 resume 응답으로 구분한다.
      session.revoked = true;
      const expectedOwner = {
        hostId: extensionHostId,
        serverUrl: session.serverUrl,
        runId: session.runId,
        clientId: session.clientId,
        seatId: session.seatId,
        ticket: session.sessionToken,
      };
      // heartbeat 자체가 종료 작업의 대기 대상이므로 여기서 종료를 기다리지 않는다.
      startupConnection = disconnect({
        silent: true,
        preserveSession: true,
      }).then(() => restoreEditorSession({ expectedOwner }));
      return;
    }
    if (sessionRejected(error)) {
      session.revoked = true;
      if (error.status === 410)
        vscode.window.showWarningMessage(
          "Chrome 연결이 종료되었습니다. 다시 접속해 주세요.",
        );
      void disconnect();
      return;
    }
    session.ready = false;
    stopRealtimeSocket(session);
    for (const operation of session.agentToolOperations?.values() ?? [])
      operation.controller.abort();
    session.reconnecting = true;
    updateStatus("재연결 대기");

    // 일시적 연결 장애가 계속되면 화면 공유만 종료하고 복원 시도는 유지한다.
    if (!isTransient(error)) void session.screenShare?.close();
  }
}

// 느린 도구 호출이 heartbeat를 막지 않도록 분리한다.
async function serveAgentTool(session, job) {
  const diagnosisRead = job.purpose === "diagnosis";
  const dashboardRead =
    job.purpose === "dashboard" && job.name === "read_source_file";
  if (
    (!dashboardRead && !session.aiAnalysisAllowed) ||
    !session.workSharingAllowed ||
    !session.workSnapshots ||
    !hasShareableWorkspace()
  )
    return;
  session.agentToolOperations ??= new Map();
  session.completedAgentToolIds ??= new Set();
  if (
    session.agentToolOperations.has(job.id) ||
    session.completedAgentToolIds.has(job.id)
  )
    return;
  const operation = { id: job.id, controller: new AbortController() };
  session.agentToolOperations.set(job.id, operation);
  session.completedAgentToolIds.add(job.id);
  if (session.completedAgentToolIds.size > 256)
    session.completedAgentToolIds.delete(
      session.completedAgentToolIds.values().next().value,
    );
  const collector = session.workSnapshots;
  const runId = session.runId;
  const canSend = () =>
    activeSession === session &&
    session.ready &&
    session.workSnapshots === collector &&
    session.runId === runId &&
    (dashboardRead || session.aiAnalysisAllowed) &&
    session.workSharingAllowed &&
    hasShareableWorkspace();
  try {
    const accepted = await runAgentTool(job, {
      invoke: (name, args, signal) =>
        diagnosisRead
          ? collector.readDiagnosisFile(name, args, signal, job.captureId)
          : dashboardRead
            ? collector.readDashboardSource(args, signal)
            : collector.invokeTool(name, args, signal),
      deliver: (result, options) =>
        sendRequest(
          session,
          "agent:result",
          { toolId: job.id, result },
          { ...options, timeoutMs: 5000, canSend },
        ),
      signal: operation.controller.signal,
      canSend,
    });
    if (!accepted && !operation.controller.signal.aborted)
      log("warn", "agent_tool_result_not_accepted", undefined, {
        toolId: job.id,
      });
  } catch (error) {
    if (!operation.controller.signal.aborted)
      log(
        isExpectedServerShutdownError(session, error) ? "debug" : "warn",
        "agent_tool_delivery_failed",
        error,
      );
  } finally {
    session.agentToolOperations.delete(job.id);
  }
}

function updateStatus(text) {
  if (!statusBar) return;
  const icon = activeSession
    ? activeSession.reconnecting
      ? "sync"
      : "plug"
    : "debug-disconnect";
  let sharingStatus = "";
  if (activeSession && !activeSession.workSnapshots?.canCaptureHelp()) {
    sharingStatus = vscode.workspace.isTrusted
      ? activeSession.collectorStartupFailures
        ? " · 실습 자료 수집 재시도 중"
        : vscode.workspace.workspaceFolders?.some(({ uri }) =>
              isProtectedUri(uri),
            )
          ? " · 서버 자료 보호 중"
          : " · 실습 자료 대기"
      : " · 폴더 신뢰 필요";
  } else if (activeSession) {
    sharingStatus = activeSession.workSnapshots
      ? " · 작업 공유 ON"
      : " · 작업 공유 OFF";
  }
  statusBar.text = `$(${icon}) LCT: ${text}${sharingStatus}`;
  statusBar.command =
    vscode.workspace.isTrusted === false
      ? "workbench.trust.manage"
      : activeSession
        ? "lectureControl.disconnect"
        : "lectureControl.connect";
  statusBar.tooltip =
    vscode.workspace.isTrusted === false
      ? "실습 폴더 신뢰 설정 열기"
      : activeSession
        ? `${activeSession.lectureName || "Lecture Control Tower"}\n클릭하여 연결 해제`
        : "Lecture Control Tower\n클릭하여 연결";
  statusBar.accessibilityInformation = {
    label: `Lecture Control Tower: ${text}`,
  };
}

const { parseConnectionIdentity } = require("./network/connectionIdentity");

// 통합 터미널의 PID는 비동기 API이며, 복원 중에는 아직 값이 없을 수 있다.
async function refreshTerminalProcesses({ fresh = false } = {}) {
  if (terminalRefreshTask) return terminalRefreshTask;
  const terminals = [...(vscode.window.terminals ?? [])];
  terminalRefreshTask = (async () => {
    const controller = new AbortController();
    try {
      const resolved = [];
      await Promise.race([
        Promise.all(
          terminals.map(async (terminal) => {
            try {
              const pid = await terminal.processId;
              resolved.push([terminal, pid]);
            } catch {}
          }),
        ),
        sleep(1000, undefined, { signal: controller.signal }),
      ]);
      const hasNewTerminal = resolved.some(
        ([terminal, pid]) =>
          Number.isSafeInteger(pid) &&
          pid > 0 &&
          terminalProcesses.get(terminal)?.pid !== pid,
      );
      const runtimeRunId = readLocalServerRuntimeMarker()?.runId;
      const runtimeChanged = runtimeRunId !== observedRuntimeRunId;
      observedRuntimeRunId = runtimeRunId;
      // 원격 수강생은 로컬 서버가 없다면 초기 등록 및 새 터미널 생성 시에만 OS를 조회한다.
      if (
        fresh ||
        hasNewTerminal ||
        runtimeChanged ||
        runtimeRunId ||
        !windowProcessTable.size
      ) {
        const updatedTable = await refreshProcessTable({
          fresh: fresh || hasNewTerminal || runtimeChanged,
        });
        // 일시적 조회 실패로 이미 확인한 프로세스 식별 정보를 즉시 잃지 않는다.
        if (updatedTable.size || !windowProcessTable.size)
          windowProcessTable = updatedTable;
      }
      const processTable = windowProcessTable;
      for (const [terminal, pid] of resolved) {
        if (!Number.isSafeInteger(pid) || pid <= 0) continue;
        const previous = terminalProcesses.get(terminal);
        // 이미 관측했던 터미널 PID가 재사용되더라도 새 프로세스로 간주하지 않는다.
        if (previous?.pid === pid) continue;
        const identity = processIdentity(processTable.get(pid));
        if (identity) terminalProcesses.set(terminal, identity);
      }
    } finally {
      controller.abort();
    }
  })().finally(() => {
    terminalRefreshTask = undefined;
  });
  return terminalRefreshTask;
}

function currentTerminalIdentities() {
  return (vscode.window.terminals ?? [])
    .map((terminal) => terminalProcesses.get(terminal))
    .filter(Boolean);
}

function localServerRuntime() {
  return readLocalServerRuntime(undefined, {
    processTable: windowProcessTable,
  });
}

function isCurrentWindowExcluded() {
  return isServerWindow(localServerRuntime(), currentTerminalIdentities());
}

function isCurrentWindowEligible() {
  return !isCurrentWindowExcluded();
}

async function delegateFromExcludedWindow(identity, projectRoot) {
  clearTimeout(handoffFallbackTimer);
  cancelPendingHandoff?.();
  cancelPendingHandoff = undefined;
  const attemptedHostIds = new Set();
  const handoffDeadline = Date.now() + 45_000;

  async function routeLaunch() {
    if (shuttingDown) return;
    if (Date.now() >= handoffDeadline)
      throw Error(
        "VS Code 연동 요청 시간이 초과되었습니다. Chrome에서 다시 연결하세요.",
      );
    await refreshTerminalProcesses({ fresh: true });
    if (shuttingDown) return;
    const eligibleWindows = listEligibleWindows({
      excludeHostId: extensionHostId,
      runtime: localServerRuntime(),
      processTable: windowProcessTable,
    });
    const target = eligibleWindows.find(
      (window) => !attemptedHostIds.has(window.hostId),
    );
    if (target) {
      attemptedHostIds.add(target.hostId);
      const pending = writeTargetedLaunch(target.hostId, identity, {
        projectRoot,
      });
      cancelPendingHandoff = pending.cancel;
      // 창이 닫히거나 폴더 전환으로 티켓을 받지 못하면 다음 창으로 전달한다.
      handoffFallbackTimer = setTimeout(() => {
        if (shuttingDown || !pending.cancel()) return;
        void routeLaunch().catch((error) =>
          vscode.window.showErrorMessage(`Chrome 연동 실패: ${error.message}`),
        );
      }, 6000);
      handoffFallbackTimer?.unref?.();
      return;
    }
    // 운영 환경에서는 실습 폴더를 강제로 열지 않고 빈 새 창으로 연동한다.
    const pending = writeWindowLaunch(identity, { projectRoot });
    cancelPendingHandoff = pending.cancel;
    try {
      await openNewVscodeWindow({ projectRoot });
    } catch (error) {
      pending.cancel();
      throw error;
    }
  }

  await routeLaunch();
}

async function connectFromChrome(uri, launch) {
  if (connecting) {
    vscode.window.showWarningMessage(
      "기존 연결 또는 접속 절차를 먼저 종료하세요.",
    );
    return;
  }
  cancelSessionResume();
  connecting = true;
  try {
    await disconnectTask;
    if (!launch && uri?.path !== "/connect") return;
    const identity = launch?.identity ?? parseConnectionIdentity(uri.query);
    await refreshTerminalProcesses({ fresh: true });
    const localRuntime = localServerRuntime() ?? null;
    const projectRoot = launch?.projectRoot ?? localRuntime?.projectRoot;
    if (!isCurrentWindowEligible()) {
      if (!launch && identity.serverUrl === PRODUCTION_SERVER) {
        await delegateFromExcludedWindow(identity, projectRoot);
        return;
      }
      vscode.window.showWarningMessage(
        "서버를 실행하는 VS Code 창은 연동 대상이 아닙니다.",
      );
      return;
    }
    // 직접 요청 또는 다른 창에서 전달된 연동 요청은 해당 창을 전면에 표시한다.
    try {
      await vscode.commands.executeCommand("workbench.action.focusWindow");
    } catch (error) {
      log("warn", "editor_window_focus_failed", error);
    }
    if (
      launch?.openPracticeWorkspace &&
      !isPracticeWorkspace(vscode.workspace.workspaceFolders, projectRoot)
    ) {
      // 폴더 열기로 확장 호스트가 교체되므로 일회용 티켓을 새 실습 호스트에 전달한다.
      const pending = writeDevelopmentLaunch(projectRoot, identity);
      // openFolder는 현재 확장 호스트 종료를 기다릴 수 있으므로 여기서 await하지 않는다.
      void Promise.resolve()
        .then(() =>
          vscode.commands.executeCommand(
            "vscode.openFolder",
            vscode.Uri.file(pending.workspace),
            { forceReuseWindow: true },
          ),
        )
        .catch(async (error) => {
          log("warn", "practice_workspace_open_failed", error);
          try {
            await openNewVscodeWindow({
              workspace: pending.workspace,
              projectRoot,
            });
          } catch (launchError) {
            pending.cancel();
            vscode.window.showErrorMessage(
              `Chrome 연동 실패: ${launchError.message}`,
            );
          }
        });
      return;
    }
    const previousSession = activeSession;
    const sameSession =
      previousSession &&
      ["serverUrl", "clientId", "seatId", "runId"].every(
        (key) => previousSession[key] === identity[key],
      );
    // 동일한 URI가 다시 전달되더라도 이미 소비한 티켓은 재전송하지 않는다.
    if (sameSession && previousSession.pairTicket === identity.ticket) return;
    // 등록된 운영 서버의 최초 연동과 동일 수강생의 재연동은 Chrome 동의 및 일회용 티켓을 사용한다.
    // 활성 연결의 다른 서버·수강생·좌석으로 전환하거나 확인되지 않은 로컬 서버는 기존 확인을 유지한다.
    const sameStudent =
      previousSession &&
      ["serverUrl", "clientId", "seatId"].every(
        (key) => previousSession[key] === identity[key],
      );
    const autoApproved =
      (identity.serverUrl === PRODUCTION_SERVER &&
        (!previousSession || sameStudent)) ||
      Boolean(launch && identity.serverUrl !== PRODUCTION_SERVER) ||
      Boolean(localRuntime && localRuntime.runId === identity.runId);
    if (!autoApproved) {
      const selection = await vscode.window.showWarningMessage(
        previousSession
          ? "기존 VS Code 연동을 새 Chrome 연결로 변경할까요?"
          : "Chrome에서 요청한 강의 서버가 맞는지 확인하세요.",
        {
          modal: true,
          detail: `${identity.serverUrl}\n좌석: ${identity.seatId}\n승인하면 Chrome에서 동의한 범위의 실습 정보가 이 서버에 공유됩니다.`,
        },
        "연결",
      );
      if (selection !== "연결") return;
    }
    await refreshTerminalProcesses();
    if (shuttingDown || !isCurrentWindowEligible()) return;
    const session = {
      serverUrl: identity.serverUrl,
      projectRoot,
      clientId: identity.clientId,
      seatId: identity.seatId,
      runId: identity.runId,
      sessionToken: identity.ticket,
      pairTicket: identity.ticket,
      extensionHostId,
      attendanceMode: identity.seatId.startsWith("online-")
        ? "online"
        : "onsite",
      ready: true,
      heartbeatPingAck: true,
      heartbeatTelemetry: true,
      binaryChunks: true,
      workAbort: new AbortController(),
    };
    const result = await sendRequest(
      session,
      "editor/pair",
      {},
      { maxAttempts: 1 },
    );
    if (
      result.workSharingAllowed !== true ||
      typeof result.sessionToken !== "string" ||
      result.sessionToken.length !== 43 ||
      !/^[A-Za-z0-9_-]{43}$/.test(result.sessionToken) ||
      !Number.isSafeInteger(result.seatNumber) ||
      result.seatNumber < 1
    )
      throw Error("실습 정보 공유 권한을 확인하세요.");
    session.sessionToken = result.sessionToken;
    session.seatNumber = result.seatNumber;
    session.layoutGeneration = result.layoutGeneration;
    session.aiAnalysisAllowed = result.aiAnalysisAllowed === true;
    // 새 티켓이 검증된 후에만 기존 연결을 정리한다.
    if (disconnectTask) await disconnectTask;
    if (previousSession && activeSession === previousSession) {
      // 같은 좌석 재연동 또는 서버 재시작은 이전 토큰을 이미 무효화한다.
      if (
        sameSession ||
        (previousSession.serverUrl === identity.serverUrl &&
          previousSession.runId !== identity.runId)
      )
        previousSession.revoked = true;
      await disconnect({ silent: true });
    }
    await saveEditorSession(session);
    completeConnection(session);
  } catch (error) {
    vscode.window.showErrorMessage(`Chrome 연동 실패: ${error.message}`);
    if (!activeSession) updateStatus("미접속");
  } finally {
    connecting = false;
  }
}

// 일회용 티켓 대신 서버가 발급한 편집기 토큰만 안전하게 보관한다.
async function saveEditorSession(session) {
  try {
    const { serverUrl, clientId, seatId, runId, sessionToken, projectRoot } =
      session;
    await secretStorage?.store(
      SESSION_STORAGE_KEY,
      JSON.stringify({
        serverUrl,
        clientId,
        seatId,
        runId,
        ticket: sessionToken,
        hostId: extensionHostId,
        ...(projectRoot ? { projectRoot } : {}),
      }),
    );
  } catch (error) {
    log("warn", "session_storage_failed", error);
    vscode.window.showWarningMessage(
      "VS Code 보안 저장소에 연동 정보를 저장하지 못했습니다. 창을 다시 열면 Chrome에서 다시 연동해야 할 수 있습니다.",
    );
  }
}

async function clearEditorSession({
  force = false,
  expected = undefined,
} = {}) {
  try {
    const saved = await secretStorage?.get(SESSION_STORAGE_KEY);
    if (expected !== undefined && saved !== expected) return;
    if (
      expected === undefined &&
      saved &&
      !force &&
      JSON.parse(saved).hostId !== extensionHostId
    )
      return;
    await secretStorage?.delete(SESSION_STORAGE_KEY);
  } catch (error) {
    log("warn", "session_storage_clear_failed", error);
  }
}

function cancelSessionResume() {
  clearTimeout(sessionResumeTimer);
  sessionResumeTimer = undefined;
}

function scheduleSessionResume(options, delay) {
  cancelSessionResume();
  sessionResumeTimer = setTimeout(() => {
    sessionResumeTimer = undefined;
    startupConnection = restoreEditorSession(options);
  }, delay);
  sessionResumeTimer?.unref?.();
}

async function restoreEditorSession({
  expectedOwner,
  failures = 0,
  storageRetryUntil = Date.now() + 5000,
  skipLiveOwner = false,
} = {}) {
  if (!secretStorage || connecting || activeSession || shuttingDown) return;
  connecting = true;
  let saved;
  try {
    if (disconnectTask) await disconnectTask;
    await refreshTerminalProcesses();
    saved = await secretStorage.get(SESSION_STORAGE_KEY);
    if (!saved) {
      // 새 확장 호스트가 이전 호스트의 보안 저장소 쓰기보다 먼저 시작할 수 있다.
      if (
        !expectedOwner &&
        Date.now() < storageRetryUntil &&
        isCurrentWindowEligible() &&
        !shuttingDown
      ) {
        scheduleSessionResume({ storageRetryUntil }, 1000);
      }
      return;
    }
    let storedSession, identity;
    try {
      storedSession = JSON.parse(saved);
      identity = parseConnectionIdentity(saved);
    } catch (error) {
      await clearEditorSession({ expected: saved });
      updateStatus("Chrome 연결 대기");
      return;
    }
    // 이전 호스트의 heartbeat 복구가 이미 다른 창으로 넘어간 연동을 가져가지 않도록 한다.
    if (
      expectedOwner &&
      Object.keys(expectedOwner).some(
        (key) => storedSession[key] !== expectedOwner[key],
      )
    )
      return;
    if (
      skipLiveOwner &&
      storedSession.hostId !== extensionHostId &&
      listEligibleWindows({
        excludeHostId: extensionHostId,
        runtime: localServerRuntime(),
        processTable: windowProcessTable,
      }).some(({ hostId }) => hostId === storedSession.hostId)
    )
      return;
    const projectRoot =
      storedSession.projectRoot ?? localServerRuntime()?.projectRoot;
    if (!isCurrentWindowEligible() || shuttingDown) return;
    const session = {
      serverUrl: identity.serverUrl,
      projectRoot,
      clientId: identity.clientId,
      seatId: identity.seatId,
      runId: identity.runId,
      sessionToken: identity.ticket,
      extensionHostId,
      attendanceMode: identity.seatId.startsWith("online-")
        ? "online"
        : "onsite",
      ready: true,
      heartbeatPingAck: true,
      heartbeatTelemetry: true,
      binaryChunks: true,
      workAbort: new AbortController(),
    };
    updateStatus("자동 재연결 중");
    const result = await sendRequest(
      session,
      "editor/resume",
      {},
      { maxAttempts: 1 },
    );
    if (
      result.workSharingAllowed !== true ||
      result.sessionToken !== session.sessionToken ||
      !Number.isSafeInteger(result.seatNumber) ||
      result.seatNumber < 1
    )
      throw Object.assign(Error("편집기 세션을 확인할 수 없습니다."), {
        code: "INVALID_RESUME_RESPONSE",
        status: 502,
      });
    session.seatNumber = result.seatNumber;
    session.layoutGeneration = result.layoutGeneration;
    session.aiAnalysisAllowed = result.aiAnalysisAllowed === true;
    await saveEditorSession(session);
    completeConnection(session);
  } catch (error) {
    const hostConflict =
      error.status === 409 && error.code === "HOST_ALREADY_ACTIVE";
    if (
      ((hostConflict && !expectedOwner) || isResumeRetryable(error)) &&
      !shuttingDown
    ) {
      // 이전 호스트 종료 지연 및 일시적 통신 장애에서는 저장된 토큰으로 재시도한다.
      updateStatus(
        hostConflict ? "이전 실습 창 연결 해제 대기" : "자동 재연결 대기",
      );
      scheduleSessionResume(
        { expectedOwner, failures: failures + 1, storageRetryUntil },
        retryDelay(failures + 1, error.retryAfter),
      );
      return;
    }
    if (error.code !== "HOST_ALREADY_ACTIVE" && sessionRejected(error))
      await clearEditorSession({ expected: saved });
    log(
      isExpectedServerShutdownError(null, error) ? "debug" : "warn",
      "session_restore_failed",
      error,
    );
    updateStatus("Chrome 연결 대기");
  } finally {
    connecting = false;
  }
}

function protectedProjectRoot() {
  return readLocalServerProjectRoot() ?? localServerRuntime()?.projectRoot;
}

function isProtectedUri(uri) {
  if (uri?.scheme !== "file") return false;
  return [activeSession?.projectRoot, protectedProjectRoot()].some((root) =>
    isServerProjectWorkspace([{ uri }], root),
  );
}

function hasShareableWorkspace() {
  if (!vscode.workspace.isTrusted) return false;
  const runtimeRoot = protectedProjectRoot();
  const projectRoot = activeSession?.projectRoot ?? runtimeRoot;
  const folders = vscode.workspace.workspaceFolders;
  // 보호 경로의 터미널은 개별 실행에서 제외하고 다른 실습 터미널은 유지한다.
  return (
    isCurrentWindowEligible() &&
    isWorkspaceShareable(folders, activeSession?.serverUrl, projectRoot) &&
    !isServerProjectWorkspace(folders, runtimeRoot)
  );
}

function watchCompanionWorkspace(session) {
  function sync() {
    if (activeSession !== session) return;
    if (!isCurrentWindowEligible()) {
      void disconnect({ silent: true, preserveSession: true });
      return;
    }
    const shareableWorkspace = hasShareableWorkspace();
    if (!shareableWorkspace && !session.workspaceCollectionBlocked) {
      log("info", "work_collection_scope_unavailable", undefined, {
        trusted: vscode.workspace.isTrusted,
        workspaceCount: vscode.workspace.workspaceFolders?.length ?? 0,
      });
    }
    session.workspaceCollectionBlocked = !shareableWorkspace;
    powerShellIntegration?.sync(
      session.workSharingAllowed === true && shareableWorkspace,
    );
    if (!shareableWorkspace) {
      clearTimeout(session.collectorRetryTimer);
      session.collectorRetryTimer = undefined;
      session.workspaceAdvertised = false;
      for (const operation of session.agentToolOperations?.values() ?? [])
        operation.controller.abort();
      // 연동은 유지하되 보호된 폴더로 전환하면 기존 수집기를 즉시 중단한다.
      if (session.workSnapshots) {
        const collector = session.workSnapshots;
        session.workSnapshots = null;
        session.collectorDisposal = collector
          .dispose()
          .catch((error) => log("warn", "work_collector_dispose_failed", error))
          .finally(() => {
            session.collectorDisposal = undefined;
            if (activeSession === session && hasShareableWorkspace()) sync();
          });
      }
      requestHeartbeat(session, 0);
      return;
    }
    if (session.collectorDisposal) return;
    if (session.workSnapshots) {
      if (!session.workspaceAdvertised) requestHeartbeat(session, 0);
      return;
    }
    if (session.collectorStartup) return;
    clearTimeout(session.collectorRetryTimer);
    session.collectorRetryTimer = undefined;
    session.collectorStartup = attachWorkCollector(session)
      .then(() => {
        if (activeSession !== session || !session.workSnapshots) return;
        session.collectorStartupFailures = 0;
        requestHeartbeat(session, 0);
      })
      .catch((error) => {
        log("error", "work_collector_start_failed", error);
        if (activeSession !== session || !hasShareableWorkspace()) return;
        // 일시적인 로컬 저장소/수집 초기화 실패는 파일 편집 없이도 복구한다.
        session.collectorStartupFailures =
          (session.collectorStartupFailures ?? 0) + 1;
        if (session.collectorStartupFailures === 1)
          vscode.window.showWarningMessage(
            "LCT: 실습 정보 수집을 시작하지 못했습니다. 자동으로 다시 시도합니다.",
          );
        const delay = Math.min(
          30000,
          1000 * 2 ** Math.min(session.collectorStartupFailures - 1, 5),
        );
        session.collectorRetryTimer = setTimeout(sync, delay);
        requestHeartbeat(session, 0);
      })
      .finally(() => {
        session.collectorStartup = null;
      });
  }
  session.syncWorkspaceSharing = sync;
  session.workspaceListeners = [
    vscode.workspace.onDidGrantWorkspaceTrust?.(sync),
    vscode.workspace.onDidChangeWorkspaceFolders?.(sync),
  ].filter(Boolean);
  sync();
}

async function attachWorkCollector(session) {
  if (!storagePath)
    throw Error("로컬 작업 데이터 저장 위치를 사용할 수 없습니다.");
  // 재동의 후 동일 서버 실행·좌석·AI 동의 범위의 작업만 복구한다.
  const getWorkspaceScope = () =>
    (vscode.workspace.workspaceFolders ?? [])
      .map((folder) => folder.uri.toString())
      .sort();
  const { createScopedSnapshotQueue } = require("./network/snapshotQueue");
  const deliveryQueue = createScopedSnapshotQueue(
    join(storagePath, "snapshot-queue"),
    session,
    getWorkspaceScope,
  );
  if (activeSession !== session || !hasShareableWorkspace()) return;
  const collector = require("./capture/workSnapshots").createWorkSnapshots({
    logger: log,
    canCollect: () =>
      activeSession === session &&
      session.workSharingAllowed === true &&
      hasShareableWorkspace(),
    isProtectedUri,
    deliveryQueue,
    shareEnvironment: true,
    liveUpdates: true,
    aiAnalysisAllowed: session.aiAnalysisAllowed === true,
    onPending: () => queueFlush(session, true),
    onSummary: () => {
      if (!session.heartbeatTelemetry) {
        queueFlush(session, true);
        return;
      }
      const nextCoverage =
        session.workSnapshots?.pendingSummary()?.monitoring?.terminalCoverage;
      const coverageChanged =
        nextCoverage !== undefined &&
        nextCoverage !== session.lastReportedTerminalCoverage;
      if (nextCoverage !== undefined)
        session.lastReportedTerminalCoverage = nextCoverage;
      requestHeartbeat(session, coverageChanged ? 0 : FALLBACK_HEARTBEAT_MS);
    },
    onQueueError: (error) => {
      log("error", "snapshot_queue_write_failed", error);
      vscode.window.showWarningMessage(
        `LCT: 새 스냅샷을 로컬에 저장하지 못했습니다. 기존 대기 데이터는 유지됩니다. (${error.message})`,
      );
    },
  });
  try {
    // 디스크 대기열 초기화 중에도 셸 실행 이벤트를 구독하여 최초 명령을 놓치지 않는다.
    await deliveryQueue.ready;
    if (activeSession !== session || !hasShareableWorkspace()) {
      await collector.dispose();
      return;
    }
    await collector.initialize();
    if (activeSession !== session || !hasShareableWorkspace()) {
      await collector.dispose();
      return;
    }
    session.workSnapshots = collector;
  } catch (error) {
    await collector
      .dispose()
      .catch((disposeError) =>
        log("warn", "work_collector_dispose_failed", disposeError),
      );
    throw error;
  }
}

function applyStudentState(session, state) {
  if (activeSession !== session) return;
  session.seatNumber = state.seatNumber ?? session.seatNumber;
  if (typeof state.lectureName === "string")
    session.lectureName = state.lectureName;
  updateStatus(`연결됨 (${seatText(session)})`);
  if (state.pingId && state.pingId !== session.acknowledgedPing) {
    session.acknowledgedPing = state.pingId;

    if (!session.heartbeatPingAck) queueFlush(session, true);
    else requestHeartbeat(session, 0);
  } else if (!state.pingId) session.acknowledgedPing = null;
  if (
    state.screenShareInvite &&
    session.lastShareInvite !== state.screenShareInvite
  ) {
    session.lastShareInvite = state.screenShareInvite;
    void (async () => {
      const choice = await vscode.window.showInformationMessage(
        "조교가 화면 공유를 요청했습니다. 공유할 화면은 브라우저에서 직접 선택합니다.",
        "화면 공유",
        "거절",
      );
      if (activeSession !== session) return;
      try {
        await sendRequest(session, "screen-share/dismiss", {
          invite: state.screenShareInvite,
          accepted: choice === "화면 공유",
        });
        if (choice === "화면 공유")
          await startScreenShare(state.screenShareInvite);
      } catch (error) {
        vscode.window.showWarningMessage(
          `화면 공유 요청 처리 실패: ${error.message}`,
        );
      }
    })();
  }
}

function startFlush(session) {
  const operation = flushWork(session);
  session.flushPromise = operation;
  void operation.finally(() => {
    if (session.flushPromise === operation) session.flushPromise = null;
  });
}

function queueFlush(session, force = false) {
  if (force) session.flushRequested = true;
  if (
    activeSession !== session ||
    !session.ready ||
    session.flushing ||
    session.timer
  )
    return;
  session.timer = setTimeout(() => {
    session.timer = null;
    startFlush(session);
  }, 50);
}

const CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
async function deliverWork(session, workSnapshots, telemetry) {
  const collector = session.workSnapshots;
  const canSend = () =>
    activeSession === session &&
    session.workSnapshots === collector &&
    hasShareableWorkspace();
  const extra = {
    ...(!session.heartbeatPingAck
      ? { acknowledgedPing: session.acknowledgedPing }
      : {}),
    telemetry,
    aiAnalysisAllowed: session.aiAnalysisAllowed === true,
  };
  if (!workSnapshots.length)
    return sendRequest(session, "work:sync", extra, { canSend });
  const snapshot = workSnapshots[0];
  const bytes = snapshot.queueFile
    ? null
    : Buffer.from(JSON.stringify(snapshot));
  const totalBytes = snapshot.queueFile?.size ?? bytes.length;
  if (totalBytes > MAX_SNAPSHOT_BYTES)
    throw Object.assign(Error("스냅샷 크기 한도 초과"), {
      status: 413,
      code: "SNAPSHOT_TOO_LARGE",
    });
  if (totalBytes <= CHUNK_BYTES && !snapshot.queueFile)
    return sendRequest(
      session,
      "work:sync",
      { ...extra, workSnapshots },
      { canSend },
    );
  // 디스크 대기열의 원본 JSON을 4 MiB씩 읽어 재직렬화 및 전체 Buffer 생성을 피한다.
  const file = snapshot.queueFile
    ? await require("node:fs/promises").open(snapshot.queueFile.path, "r")
    : null;
  try {
    if (file && (await file.stat()).size !== totalBytes)
      throw Error("대기열 파일 크기가 변경되었습니다.");
    for (let offset = 0; offset < totalBytes;) {
      const length = Math.min(CHUNK_BYTES, totalBytes - offset);
      const chunk = file
        ? Buffer.allocUnsafe(length)
        : bytes.subarray(offset, offset + length);
      if (file) {
        let read = 0;
        while (read < length) {
          const { bytesRead } = await file.read(
            chunk,
            read,
            length - read,
            offset + read,
          );
          if (!bytesRead) throw Error("대기열 파일 읽기 중단");
          read += bytesRead;
        }
      }
      const result = await sendRequest(
        session,
        "work:chunk",
        {
          uploadId: snapshot.id,
          offset,
          totalBytes,
          data: chunk,
        },
        { canSend },
      );
      if (
        !Number.isSafeInteger(result.receivedBytes) ||
        result.receivedBytes < offset + length ||
        result.receivedBytes > totalBytes ||
        (result.receivedBytes !== totalBytes &&
          result.receivedBytes % CHUNK_BYTES !== 0)
      )
        throw Error("청크 수신 확인 누락");
      offset = result.receivedBytes;
      // 작은 긴급 스냅샷은 별도 업로드 예약 없이 청크 경계에서 우선 전송한다.
      if (offset < totalBytes) {
        const [next] =
          (await session.workSnapshots?.pending({
            fileBackedAbove: CHUNK_BYTES,
          })) ?? [];
        if (
          next &&
          next.id !== snapshot.id &&
          !next.queueFile &&
          (next.trigger === "help_requested" ||
            /_error$/.test(next.trigger ?? ""))
        )
          return null;
      }
    }
  } finally {
    if (file) await file.close();
  }
  return sendRequest(
    session,
    "work:sync",
    { ...extra, uploadId: snapshot.id },
    { canSend },
  );
}

async function flushWork(session) {
  if (
    activeSession !== session ||
    !session.ready ||
    session.flushing ||
    session.workspaceAdvertised === false ||
    !hasShareableWorkspace()
  )
    return;
  session.flushing = true;
  let retry = false;
  let retryAfter;
  try {
    while (activeSession === session && session.ready) {
      const collector = session.workSnapshots;
      const telemetry = session.heartbeatTelemetry
        ? undefined
        : (collector?.pendingSummary() ?? undefined);
      const workSnapshots =
        (await collector?.pending({
          fileBackedAbove: CHUNK_BYTES,
        })) ?? [];
      if (
        activeSession !== session ||
        !session.ready ||
        session.workspaceAdvertised === false ||
        collector !== session.workSnapshots ||
        !hasShareableWorkspace()
      )
        break;
      if (!session.flushRequested && !telemetry && !workSnapshots.length) break;
      session.flushRequested = false;
      let response;
      try {
        response = await deliverWork(session, workSnapshots, telemetry);
        if (response === null) continue;
      } catch (error) {
        // 요청 전체의 오류와 개별 스냅샷의 영구 거부를 구분한다.
        if (
          workSnapshots.length &&
          ["INVALID_SNAPSHOT", "SNAPSHOT_TOO_LARGE"].includes(error.code) &&
          [400, 413, 422].includes(error.status)
        ) {
          log("warn", "work_snapshot_rejected", error, {
            snapshotIds: workSnapshots.map((item) => item.id),
          });
          await collector.reject(workSnapshots.map((item) => item.id));
          vscode.window.showWarningMessage(
            `LCT: 스냅샷 거부 (${error.code}: ${error.message}). 로컬 rejected 폴더에 보관했습니다.`,
          );
          continue;
        }
        throw error;
      }
      collector?.acknowledgeSummary(telemetry);
      await collector?.acknowledge(response.acknowledgedSnapshotIds ?? []);
      if (response.rejectedSnapshotIds?.length) {
        await session.workSnapshots?.reject(response.rejectedSnapshotIds);
        const reasons = response.rejectedSnapshots ?? [];
        log("warn", "work_snapshot_rejected", undefined, {
          snapshotIds: response.rejectedSnapshotIds,
          reasons,
        });
        vscode.window.showWarningMessage(
          `LCT: 스냅샷 거부 (${reasons.map((item) => item.code + ": " + item.reason).join(", ") || "서버 상세 사유 없음"}). 로컬 rejected 폴더에 보관했습니다.`,
        );
      }
      const processed = new Set([
        ...(response.acknowledgedSnapshotIds ?? []),
        ...(response.rejectedSnapshotIds ?? []),
      ]);
      if (workSnapshots.some((item) => !processed.has(item.id)))
        throw Error("서버의 스냅샷 수신 확인이 누락되었습니다.");
      session.workFailures = 0;
      if (workSnapshots.length && !response.rejectedSnapshotIds?.length)
        session.workSnapshots?.setDeliveryFailed?.(false);
    }
  } catch (error) {
    session.workSnapshots?.setDeliveryFailed?.(true);
    session.flushRequested = true;
    log(
      isExpectedServerShutdownError(session, error) ? "debug" : "warn",
      "work_delivery_failed",
      error,
    );
    retry =
      isTransient(error) ||
      (error.status === 410 && error.code === "UPLOAD_EXPIRED");
    retryAfter = error.retryAfter;
    if (error.status === 404 || error.status === 409) {
      session.ready = false;
      session.reconnecting = true;
      stopRealtimeSocket(session);
    }
    if (!retry && session.ready) {
      const reason = [
        error.status ? `HTTP ${error.status}` : null,
        error.code,
        error.message,
      ]
        .filter(Boolean)
        .join(" · ");
      vscode.window.showWarningMessage(
        `LCT: 작업 데이터 전송이 거부되었습니다. 로컬 대기열을 유지합니다. (${reason})`,
      );
    }
    session.workFailures = (session.workFailures ?? 0) + 1;
  } finally {
    session.flushing = false;
    if (retry && activeSession === session && session.ready && !session.timer)
      session.timer = setTimeout(
        () => {
          session.timer = null;
          startFlush(session);
        },
        retryDelay(session.workFailures ?? 0, retryAfter),
      );
    else if (!session.workFailures && session.flushRequested)
      queueFlush(session);
  }
}

function disconnect(options) {
  if (disconnectTask) return disconnectTask;
  disconnectTask = closeEditorSession(options).finally(() => {
    disconnectTask = undefined;
  });
  return disconnectTask;
}

async function closeEditorSession({
  silent = false,
  preserveSession = false,
} = {}) {
  const session = activeSession;
  powerShellIntegration?.sync(false);
  if (!session) {
    if (!preserveSession) await clearEditorSession();
    return;
  }
  activeSession = null;
  if (!preserveSession) await clearEditorSession();

  for (const operation of session.agentToolOperations?.values() ?? [])
    operation.controller.abort();
  session.workAbort?.abort();
  for (const listener of session.workspaceListeners ?? []) listener.dispose();
  clearTimeout(session.timer);
  clearTimeout(session.heartbeatTimer);
  clearTimeout(session.collectorRetryTimer);
  stopRealtimeSocket(session);
  updateStatus("연결 해제 중");

  try {
    await Promise.allSettled([
      Promise.resolve().then(() => session.screenShare?.close()),
      Promise.resolve().then(() => session.workSnapshots?.dispose()),
      session.flushPromise,
      session.heartbeatPromise,
      session.collectorStartup,
      session.collectorDisposal,
    ]);
    // 좌석은 Chrome에서 관리하므로 VS Code는 편집기 연동만 중단한다.
    if (!session.revoked)
      await sendRequest(
        session,
        "suspend",
        preserveSession ? { preserveSession: true } : {},
        { timeoutMs: 2500 },
      );
  } catch (error) {
    log(
      isExpectedServerShutdownError(session, error) ? "debug" : "warn",
      "disconnect_unconfirmed",
      error,
    );
    if (!silent)
      vscode.window.showWarningMessage(
        "편집기 연결 해제를 확인하지 못했습니다. Chrome에서 연결 상태를 확인하세요.",
      );
  } finally {
    session.ready = false;
    session.sessionToken = null;
    log("info", "local_session_closed");
    updateStatus("미접속");
  }
}

function completeConnection(session) {
  activeSession = session;
  session.ready = true;
  session.workSharingAllowed = true;
  session.workspaceAdvertised = false;
  watchCompanionWorkspace(session);
  log("info", "session_connected");
  updateStatus(`연결됨 (${seatText(session)})`);
  scheduleHeartbeat(session, Math.random() * 1000);
}

async function startScreenShare(invite) {
  const session = activeSession;
  if (!session || session.attendanceMode !== "online")
    return vscode.window.showWarningMessage(
      "온라인 수강생 연결에서만 화면 공유를 사용할 수 있습니다.",
    );
  if (!session.ready)
    return vscode.window.showWarningMessage(
      "서버 재연결 후 화면 공유를 시작하세요.",
    );
  if (session.screenShare || session.openingShare) return;
  const originalToken = session.sessionToken;
  const originalRun = session.runId;
  session.openingShare = true;
  try {
    const share = await require("./screenShare/screenShare").openScreenShare(
      session,
      sendRequest,
      typeof invite === "string" ? invite : undefined,
    );
    if (
      activeSession !== session ||
      !session.ready ||
      session.sessionToken !== originalToken ||
      session.runId !== originalRun
    )
      await share.close();
    else session.screenShare = share;
  } catch (error) {
    vscode.window.showErrorMessage(`화면 공유 실패: ${error.message}`);
  } finally {
    session.openingShare = false;
  }
}

// VS Code의 설정과 실제 확장 호스트 환경을 구분하며 프록시 주소나 인증정보는 저장하지 않는다.
function connectionEnvironment() {
  const httpSettings = vscode.workspace?.getConfiguration?.("http") ?? {
    get: () => undefined,
  };
  const proxySupport = httpSettings.get("proxySupport");
  const proxyStrictSSL = httpSettings.get("proxyStrictSSL");
  const systemCertificates = httpSettings.get("systemCertificates");
  return {
    ...(fetchEnvironment?.() ?? {}),
    vscodeVersion: vscode.version ?? null,
    remoteName: vscode.env?.remoteName ?? null,
    vscodeHttp: {
      proxyConfigured: Boolean(httpSettings.get("proxy")),
      proxySupport: ["off", "on", "fallback", "override"].includes(proxySupport)
        ? proxySupport
        : null,
      proxyStrictSSL:
        typeof proxyStrictSSL === "boolean" ? proxyStrictSSL : null,
      systemCertificates:
        typeof systemCertificates === "boolean" ? systemCertificates : null,
    },
  };
}

function watchDevelopmentBuild(context) {
  if (!context.extensionPath) return;
  const markerPath = join(__dirname, ".build-id");
  let buildId;
  try {
    buildId = readFileSync(markerPath, "utf8");
  } catch {
    return;
  }
  const onBuildChanged = () => {
    let nextBuild;
    try {
      nextBuild = readFileSync(markerPath, "utf8");
    } catch {
      return;
    }
    if (buildId === nextBuild) return;
    unwatchFile(markerPath, onBuildChanged);
    void Promise.resolve()
      .then(() =>
        vscode.commands.executeCommand("workbench.action.restartExtensionHost"),
      )
      .catch(() =>
        vscode.window.showInformationMessage(
          "개발 확장이 갱신되었습니다. Developer: Reload Window를 실행하세요.",
        ),
      );
  };
  watchFile(markerPath, { persistent: false, interval: 1000 }, onBuildChanged);
  context.subscriptions.push({
    dispose: () => unwatchFile(markerPath, onBuildChanged),
  });
}

function activate(context) {
  secretStorage = context.secrets;
  // Log 언어의 강조 표시를 사용하고 VS Code의 별도 타임스탬프는 추가하지 않는다.
  logChannel = vscode.window.createOutputChannel?.(
    "Lecture Control Tower",
    "log",
  );
  const isDevelopmentHost =
    vscode.ExtensionMode !== undefined &&
    context.extensionMode === vscode.ExtensionMode.Development;
  activeLogLevel = resolveExtensionLogLevel(isDevelopmentHost);
  // 운영 확장에는 빌드 식별 파일이 없으며 개발 호스트에서만 재시작한다.
  if (isDevelopmentHost) watchDevelopmentBuild(context);
  logDirectory = undefined;
  logFilePath = undefined;
  logFileBytes = 0;
  storagePath = context.globalStorageUri?.fsPath;
  pendingLogEntries = [];
  if (context.globalStorageUri?.fsPath) {
    try {
      const directory = join(context.globalStorageUri.fsPath, "logs");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      logDirectory = directory;
      logFilePath = createLogFilePath(directory);
      pruneLogFilesSync(directory, MAX_LOG_FILES - 1);
    } catch {
      /* 저장 위치를 만들 수 없어도 실시간 출력과 연결 기능은 유지한다. */
    }
  }
  log("info", "extension_activated", undefined, {
    transport: "fetch",
    ...connectionEnvironment(),
    workspaceTrusted: vscode.workspace.isTrusted,
    workspaceFolderCount: vscode.workspace.workspaceFolders?.length ?? 0,
    logFileName: logFilePath ? basename(logFilePath) : null,
  });
  const terminalProcessIdentities = new WeakMap();
  powerShellIntegration = createPowerShellIntegration({
    vscode,
    collection: context.environmentVariableCollection,
    canRecover: () =>
      activeSession?.workSharingAllowed === true && hasShareableWorkspace(),
    isTerminalIdle: async (terminal) => {
      const pid = await terminal.processId;
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      const table = await refreshProcessTable({ fresh: true });
      const entry = table.get(pid);
      if (
        !entry ||
        !/^(?:powershell|pwsh)(?:\.exe)?$/i.test(entry.name ?? "")
      )
        return false;
      const identity = processIdentity(entry);
      const previous = terminalProcessIdentities.get(terminal);
      if (!identity || (previous && !sameProcess(previous, identity)))
        return false;
      terminalProcessIdentities.set(terminal, identity);
      return isProcessIdle(pid, table);
    },
    logger: log,
  });
  context.subscriptions.push(powerShellIntegration);
  if (logChannel) context.subscriptions.push(logChannel);
  statusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100,
  );
  statusBar.command = "lectureControl.connect";
  updateStatus("미접속");
  statusBar.show();
  context.subscriptions.push(
    statusBar,
    ...(vscode.window.registerUriHandler
      ? [
          vscode.window.registerUriHandler({
            handleUri: async (uri) => {
              // 시작 직후 전달된 URI가 자동 복원과 충돌하지 않도록 순서를 보장한다.
              await startupConnection;
              await workspaceChangeTask;
              return uri.path === "/share-screen"
                ? startScreenShare()
                : connectFromChrome(uri);
            },
          }),
        ]
      : []),
    vscode.commands.registerCommand(
      "lectureControl.shareScreen",
      startScreenShare,
    ),
    vscode.commands.registerCommand("lectureControl.stopScreenShare", () =>
      activeSession?.screenShare?.close(),
    ),
    vscode.commands.registerCommand("lectureControl.connect", () => {
      vscode.window.showInformationMessage(
        "Chrome 확장 프로그램에서 접속하세요.",
      );
    }),
    vscode.commands.registerCommand("lectureControl.disconnect", async () => {
      cancelSessionResume();
      await startupConnection;
      cancelSessionResume();
      return disconnect();
    }),
  );
  // 좌석 등록 및 동의는 Chrome에서만 진행한다.
  updateStatus("Chrome 연결 대기");
  startupConnection = connectOrRestore();
  void syncWindowRegistration();
  const workspaceListener = vscode.workspace.onDidChangeWorkspaceFolders?.(
    () => {
      void syncWindowRegistration();
      watchPendingLaunch();
      if (!activeSession && !connecting && !shuttingDown) {
        cancelSessionResume();
        startupConnection = connectOrRestore();
      }
    },
  );
  if (workspaceListener) context.subscriptions.push(workspaceListener);
  const terminalChanged = () => {
    void syncWindowRegistration().then(() => {
      if (activeSession) activeSession.syncWorkspaceSharing?.();
    });
    watchPendingLaunch();
  };
  for (const event of [
    vscode.window.onDidOpenTerminal,
    vscode.window.onDidCloseTerminal,
  ]) {
    if (event) context.subscriptions.push(event(terminalChanged));
  }
  if (vscode.window.onDidOpenTerminal)
    context.subscriptions.push(
      vscode.window.onDidOpenTerminal((terminal) =>
        powerShellIntegration.checkTerminal(terminal),
      ),
    );
  if (vscode.window.onDidCloseTerminal)
    context.subscriptions.push(
      vscode.window.onDidCloseTerminal((terminal) =>
        powerShellIntegration.cancelCheck(terminal),
      ),
    );
  if (vscode.window.onDidStartTerminalShellExecution)
    context.subscriptions.push(
      vscode.window.onDidStartTerminalShellExecution((event) =>
        powerShellIntegration.shellExecutionStarted(event),
      ),
    );
  if (vscode.window.onDidChangeTerminalShellIntegration)
    context.subscriptions.push(
      vscode.window.onDidChangeTerminalShellIntegration(({ terminal }) => {
        powerShellIntegration.shellIntegrationChanged(terminal);
        activeSession?.syncWorkspaceSharing?.();
      }),
    );
  if (vscode.workspace.onDidChangeConfiguration)
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration(
            "terminal.integrated.shellIntegration.enabled",
          )
        )
          powerShellIntegration.sync(
            activeSession?.workSharingAllowed === true &&
              hasShareableWorkspace(),
          );
      }),
    );
  watchPendingLaunch();
}

const PENDING_LAUNCH_IDLE_POLL_MS = 750;
const PENDING_LAUNCH_CONNECTED_POLL_MS = 5_000;

function takePendingLaunch(projectRoot = localServerRuntime()?.projectRoot) {
  const folders = vscode.workspace.workspaceFolders;
  if (isCurrentWindowExcluded()) return null;
  return (
    takeDevelopmentLaunch(folders) ??
    takeTargetedLaunch(extensionHostId) ??
    takeWindowLaunch(folders, undefined, undefined, projectRoot)
  );
}

async function syncWindowRegistration() {
  clearTimeout(windowRegistryTimer);
  windowRegistryTimer = undefined;
  if (shuttingDown) {
    try {
      unregisterWindow(extensionHostId);
    } catch {}
    return;
  }
  await refreshTerminalProcesses();
  if (shuttingDown) return;
  try {
    // 서버가 시작되기 전에 등록한 창도 부모 계층 비교로 즉시 필터링할 수 있게 한다.
    registerWindow(extensionHostId, vscode.workspace.workspaceFolders, {
      terminalIdentities: currentTerminalIdentities(),
      processTable: windowProcessTable,
    });
  } catch {}
  // 서버 실행 이전에 열린 창도 등록하고 서버 시작/종료 이후 제외 여부를 다시 확인한다.
  clearTimeout(windowRegistryTimer);
  windowRegistryTimer = setTimeout(syncWindowRegistration, 10_000);
  windowRegistryTimer?.unref?.();
}

async function connectOrRestore() {
  await refreshTerminalProcesses({ fresh: true });
  windowWasExcluded = isCurrentWindowExcluded();
  const launch = takePendingLaunch();
  if (launch) return connectFromChrome(undefined, launch);
  return restoreEditorSession();
}

function watchPendingLaunch() {
  // 이미 열린 연동 가능 창이나 새로 열린 창에서 전달된 일회용 티켓을 확인한다.
  clearTimeout(developmentLaunchTimer);
  developmentLaunchTimer = undefined;
  if (shuttingDown) return;
  const pollMs = activeSession?.ready
    ? PENDING_LAUNCH_CONNECTED_POLL_MS
    : PENDING_LAUNCH_IDLE_POLL_MS;
  developmentLaunchTimer = setTimeout(async () => {
    if (!shuttingDown && !connecting) {
      await refreshTerminalProcesses();
      const excluded = isCurrentWindowExcluded();
      if (activeSession && excluded)
        await disconnect({ silent: true, preserveSession: true });
      const becameEligible = windowWasExcluded && !excluded;
      windowWasExcluded = excluded;
      // 복원된 터미널 또는 서버 종료로 창의 연동 가능 상태가 변할 수 있다.
      if (becameEligible && !activeSession) await restoreEditorSession();
      if (
        activeSession &&
        Boolean(activeSession.workSnapshots) !== hasShareableWorkspace()
      )
        activeSession.syncWorkspaceSharing?.();
      const launch = takePendingLaunch();
      if (launch) {
        cancelSessionResume();
        workspaceChangeTask = connectFromChrome(undefined, launch);
        await workspaceChangeTask;
      } else if (
        !excluded &&
        !activeSession &&
        !sessionResumeTimer &&
        secretStorage &&
        Date.now() >= nextIdleResumeCheckAt
      ) {
        // 이미 열린 창도 다른 호스트의 연결·종료 이후 저장된 토큰을 다시 확인한다.
        nextIdleResumeCheckAt = Date.now() + 10_000;
        workspaceChangeTask = restoreEditorSession({
          storageRetryUntil: 0,
          skipLiveOwner: true,
        });
        await workspaceChangeTask;
      }
    }
    watchPendingLaunch();
  }, pollMs);
  developmentLaunchTimer?.unref?.();
}

async function deactivate() {
  shuttingDown = true;
  clearTimeout(windowRegistryTimer);
  windowRegistryTimer = undefined;
  try {
    unregisterWindow(extensionHostId);
  } catch {}
  clearTimeout(developmentLaunchTimer);
  cancelSessionResume();
  clearTimeout(handoffFallbackTimer);
  await startupConnection;
  await workspaceChangeTask;
  await disconnect({ silent: true, preserveSession: true });
  clearTimeout(logWriteTimer);
  logWriteTimer = undefined;
  await flushLog();
}
module.exports = { activate, deactivate };
