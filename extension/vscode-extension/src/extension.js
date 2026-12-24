const {
  actions: realtimeActions,
  requestRealtime,
} = require("./network/realtimeRpc");
const vscode = require("vscode");
const { randomUUID } = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { mkdirSync } = require("node:fs");
const { join } = require("node:path");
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
let disconnecting = false;
let logChannel;
let logFilePath;
let storagePath;
let secretStorage;
const SESSION_STORAGE_KEY = "lectureControl.editorSession";
let logEntries = [];
let logWriteTimer;
let logWriteQueue = Promise.resolve();
let isDevelopmentHost = false;
// 한 VS Code 확장 호스트의 실행 수명에만 유효한 식별자.
const extensionHostId = randomUUID();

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

function log(level, event, error, details = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    event,
    ...details,
    ...(error
      ? {
          errorType: error.name,
          errorCode: networkErrorCode(error),
          errorMessage: error.message,
          ...(error.diagnostic ? { diagnostic: error.diagnostic } : {}),
          ...(describeNetworkError
            ? { errorChain: describeNetworkError(error) }
            : {}),
          ...(Number.isInteger(error.status)
            ? { statusCode: error.status }
            : {}),
        }
      : {}),
  };
  logChannel?.appendLine(JSON.stringify(entry));
  if (!logFilePath) return;
  logEntries.push(entry);
  if (!logWriteTimer)
    logWriteTimer = setTimeout(() => {
      logWriteTimer = undefined;
      void flushLog();
    }, 100);
}

function flushLog() {
  if (!logFilePath || !logEntries.length) return logWriteQueue;
  const destination = logFilePath;
  // 디스크 쓰기/flush 및 전체 로그 직렬화가 저장과 커널 이벤트를 동기적으로 막지 않도록 배치한다.
  logWriteQueue = logWriteQueue.then(async () => {
    const fs = require("node:fs/promises");
    const temporaryPath = `${destination}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(
        temporaryPath,
        `${JSON.stringify(logEntries, null, 2)}\n`,
        { flag: "wx", mode: 0o600, flush: true },
      );
      await fs.rename(temporaryPath, destination);
    } catch {
      logChannel?.appendLine(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          event: "extension_log_write_failed",
        }),
      );
    } finally {
      try {
        await fs.rm(temporaryPath, { force: true });
      } catch {
        /* 진단 로그는 연결을 중단하지 않는다. */
      }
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
  408, 425, 429, 500, 502, 503, 504, 522, 524,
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
      let response =
        socket?.readyState === 1 &&
        session.realtimeRpc &&
        realtimeActions.has(action) &&
        Buffer.byteLength(payload) <= 2 * 1024 * 1024
          ? await requestRealtime(
              socket,
              action,
              payload,
              Math.min(timeoutMs, options.timeoutMs ?? Infinity, remainingMs),
              signal,
            )
          : await httpRequest();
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
      log("warn", "http_request_failed", error, {
        action,
        attempt: attempt + 1,
      });
      if (
        signal?.aborted ||
        attempt === attempts - 1 ||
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
  socket?.terminate();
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
  socket.on("close", () => {
    if (!isCurrent()) return;
    stopRealtimeSocket(session);
    session.realtimeFailures = (session.realtimeFailures ?? 0) + 1;
    session.realtimeRetryAt =
      Date.now() + realtimeRetryDelay(session.realtimeFailures);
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
        if (session.recoveryRejected && activeSession === session)
          void disconnect();
        else {
          const requestedDelay = session.heartbeatRequestedDelay;
          session.heartbeatRequestedDelay = undefined;
          scheduleHeartbeat(
            session,
            session.reconnecting ? undefined : requestedDelay,
          );
        }
      });
  }, nextDelay);
}

async function heartbeat(session) {
  if (activeSession !== session) return;
  try {
    ensureRealtimeSocket(session);
    const heartbeatStartedAt = performance.now();
    const collector = session.workSnapshots;
    const workspaceReady = hasShareableWorkspace();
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
    log("warn", "heartbeat_failed", error);
    if (
      session.ready &&
      session.heartbeatFailures < 3 &&
      error.status !== 404 &&
      error.status !== 409 &&
      isTransient(error)
    )
      return;
    if ([401, 403, 404, 409, 410].includes(error.status)) {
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

    // 일시적 장애에는 화면 공유를 유지하되 인증 오류는 연결 해제로 처리한다.
    if (error.status === 400) {
      session.recoveryRejected = true;
      session.revoked = [
        "SERVER_RUN_CHANGED",
        "SESSION_REVOKED",
        "HOST_ALREADY_ACTIVE",
        "SESSION_AUTH_FAILED",
        "REGISTRATION_RETIRED",
      ].includes(error.code);
      vscode.window.showWarningMessage(
        "편집기 연동을 확인할 수 없습니다. Chrome에서 다시 연결하세요.",
      );
    } else if (!isTransient(error)) void session.screenShare?.close();
  }
}

// 느린 도구 호출이 heartbeat를 막지 않도록 분리한다.
async function serveAgentTool(session, job) {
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
        dashboardRead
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
      log("warn", "agent_tool_delivery_failed", error);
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
      ? " · 실습 자료 대기"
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
        ? `${activeSession.lectureName || "Application Name"}\n클릭하여 연결 해제`
        : "Application Name\n클릭하여 연결";
  statusBar.accessibilityInformation = {
    label: `Application Name: ${text}`,
  };
}

const { parseConnectionIdentity } = require("./network/connectionIdentity");

async function connectFromChrome(uri, localDevelopmentLaunch = false) {
  if (connecting || disconnecting || activeSession) {
    vscode.window.showWarningMessage(
      "기존 연결 또는 접속 절차를 먼저 종료하세요.",
    );
    return;
  }
  connecting = true;
  try {
    if (uri?.path !== "/connect") return;
    const identity = parseConnectionIdentity(uri.query, isDevelopmentHost);
    // 외부 URI는 누구나 만들 수 있으므로 주소 확인 전에는 티켓을 전송하지 않는다.
    if (!localDevelopmentLaunch) {
      const selection = await vscode.window.showWarningMessage(
        "Chrome에서 요청한 강의 서버가 맞는지 확인하세요.",
        {
          modal: true,
          detail: `${identity.serverUrl}\n좌석: ${identity.seatId}\n승인하면 Chrome에서 동의한 범위의 실습 정보가 이 서버에 공유됩니다.`,
        },
        "연결",
      );
      if (selection !== "연결") return;
    }
    const session = {
      serverUrl: identity.serverUrl,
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
    const { serverUrl, clientId, seatId, runId, sessionToken } = session;
    await secretStorage?.store(SESSION_STORAGE_KEY, JSON.stringify({
      serverUrl, clientId, seatId, runId, ticket: sessionToken, hostId: extensionHostId,
    }));
  } catch (error) {
    log("warn", "session_storage_failed", error);
  }
}

async function clearEditorSession({ force = false, expected = undefined } = {}) {
  try {
    const saved = await secretStorage?.get(SESSION_STORAGE_KEY);
    if (expected !== undefined && saved !== expected) return;
    if (expected === undefined && saved && !force && JSON.parse(saved).hostId !== extensionHostId) return;
    await secretStorage?.delete(SESSION_STORAGE_KEY);
  } catch (error) {
    log("warn", "session_storage_clear_failed", error);
  }
}

async function restoreEditorSession() {
  if (!secretStorage || connecting || activeSession) return;
  connecting = true;
  let saved;
  try {
    saved = await secretStorage.get(SESSION_STORAGE_KEY);
    if (!saved) return;
    // 저장된 로컬 세션은 일반 VS Code 창에서도 복원한다.
    const identity = parseConnectionIdentity(
      saved,
      JSON.parse(saved).serverUrl === "http://localhost:3000",
    );
    const session = {
      serverUrl: identity.serverUrl, clientId: identity.clientId,
      seatId: identity.seatId, runId: identity.runId,
      sessionToken: identity.ticket, extensionHostId,
      attendanceMode: identity.seatId.startsWith("online-") ? "online" : "onsite",
      ready: true, heartbeatPingAck: true, heartbeatTelemetry: true,
      binaryChunks: true, workAbort: new AbortController(),
    };
    updateStatus("자동 재연결 중");
    const result = await sendRequest(session, "editor/resume", {}, { maxAttempts: 3 });
    if (result.workSharingAllowed !== true || result.sessionToken !== session.sessionToken ||
        !Number.isSafeInteger(result.seatNumber) || result.seatNumber < 1)
      throw Error("편집기 세션을 확인할 수 없습니다.");
    session.seatNumber = result.seatNumber;
    session.layoutGeneration = result.layoutGeneration;
    session.aiAnalysisAllowed = result.aiAnalysisAllowed === true;
    await saveEditorSession(session);
    completeConnection(session);
  } catch (error) {
    if (error.status === 403 || error.status === 404)
      await clearEditorSession({ expected: saved });
    log("warn", "session_restore_failed", error);
    updateStatus("Chrome 연결 대기");
  } finally {
    connecting = false;
  }
}

function hasShareableWorkspace() {
  return (
    vscode.workspace.isTrusted === true &&
    Boolean(vscode.workspace.workspaceFolders?.length)
  );
}

function watchCompanionWorkspace(session) {
  function sync() {
    if (activeSession !== session) return;
    if (!hasShareableWorkspace()) {
      for (const operation of session.agentToolOperations?.values() ?? [])
        operation.controller.abort();
      requestHeartbeat(session, 0);
      return;
    }
    if (session.workSnapshots || session.collectorStartup) return;
    session.collectorStartup = attachWorkCollector(session)
      .then(() => {
        queueFlush(session, true);
        requestHeartbeat(session, 0);
      })
      .catch((error) => log("error", "work_collector_start_failed", error))
      .finally(() => {
        session.collectorStartup = null;
      });
  }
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
  const workspaceScope = getWorkspaceScope();
  const { createScopedSnapshotQueue } = require("./network/snapshotQueue");
  const deliveryQueue = await createScopedSnapshotQueue(
    join(storagePath, "snapshot-queue"),
    session,
    getWorkspaceScope,
  );
  if (activeSession !== session || !hasShareableWorkspace()) return;
  session.workSnapshots =
    require("./capture/workSnapshots").createWorkSnapshots({
      logger: log,
      deliveryQueue,
      shareEnvironment: true,
      liveUpdates: true,
      aiAnalysisAllowed: session.aiAnalysisAllowed === true,
      onPending: () => queueFlush(session, true),
      onSummary: () => {
        if (!session.heartbeatTelemetry) queueFlush(session, true);
        else requestHeartbeat(session, FALLBACK_HEARTBEAT_MS);
      },
      onQueueError: (error) => {
        log("error", "snapshot_queue_write_failed", error);
        vscode.window.showWarningMessage(
          `LCT: 새 스냅샷을 로컬에 저장하지 못했습니다. 기존 대기 데이터는 유지됩니다. (${error.message})`,
        );
      },
    });
  void session.workSnapshots.initialize();
  log("info", "work_collector_attached", undefined, {
    seatId: session.seatId,
    workspaceTrusted: vscode.workspace.isTrusted,
    workspaceFolderCount: workspaceScope.length,
  });
  if (!vscode.workspace.isTrusted || !workspaceScope.length)
    vscode.window.showWarningMessage(
      "LCT: 작업 정보 수집에는 신뢰된 실습 폴더가 필요합니다. Extension Development Host에서 실습 폴더를 열고 신뢰 설정을 확인하세요.",
    );
}

function applyStudentState(session, state) {
  if (activeSession !== session) return;
  session.seatNumber = state.seatNumber ?? session.seatNumber;
  if (typeof state.lectureName === "string")
    session.lectureName = state.lectureName;
  updateStatus(
    `연결됨 (${session.attendanceMode === "online" ? "온라인 " : ""}${session.seatNumber}번)`,
  );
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
  const extra = {
    ...(!session.heartbeatPingAck
      ? { acknowledgedPing: session.acknowledgedPing }
      : {}),
    telemetry,
    aiAnalysisAllowed: session.aiAnalysisAllowed === true,
  };
  if (!workSnapshots.length) return sendRequest(session, "work:sync", extra);
  const snapshot = workSnapshots[0];
  const bytes = snapshot.queueFile
    ? null
    : Buffer.from(JSON.stringify(snapshot));
  const totalBytes = snapshot.queueFile?.size ?? bytes.length;
  log("info", "work_upload_started", undefined, {
    snapshotId: snapshot.id,
    bytes: totalBytes,
    chunked: totalBytes > CHUNK_BYTES,
  });
  if (totalBytes > MAX_SNAPSHOT_BYTES)
    throw Object.assign(Error("스냅샷 크기 한도 초과"), {
      status: 413,
      code: "SNAPSHOT_TOO_LARGE",
    });
  if (totalBytes <= CHUNK_BYTES && !snapshot.queueFile)
    return sendRequest(session, "work:sync", { ...extra, workSnapshots });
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
      const result = await sendRequest(session, "work:chunk", {
        uploadId: snapshot.id,
        offset,
        totalBytes,
        data: chunk,
      });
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
        const [next] = (await session.workSnapshots?.pending({ fileBackedAbove: CHUNK_BYTES })) ?? [];
        if (next && next.id !== snapshot.id && !next.queueFile &&
            (next.trigger === "help_requested" || /_error$/.test(next.trigger ?? "")))
          return null;
      }
    }
  } finally {
    if (file) await file.close();
  }
  return sendRequest(session, "work:sync", { ...extra, uploadId: snapshot.id });
}

async function flushWork(session) {
  if (
    activeSession !== session ||
    !session.ready ||
    session.flushing ||
    !hasShareableWorkspace()
  )
    return;
  session.flushing = true;
  let retry = false;
  let retryAfter;
  try {
    while (activeSession === session && session.ready) {
      const telemetry = session.heartbeatTelemetry
        ? undefined
        : (session.workSnapshots?.pendingSummary() ?? undefined);
      const workSnapshots =
        (await session.workSnapshots?.pending({
          fileBackedAbove: CHUNK_BYTES,
        })) ?? [];
      if (
        activeSession !== session ||
        !session.ready ||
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
          await session.workSnapshots.reject(
            workSnapshots.map((item) => item.id),
          );
          vscode.window.showWarningMessage(
            `LCT: 스냅샷 거부 (${error.code}: ${error.message}). 로컬 rejected 폴더에 보관했습니다.`,
          );
          continue;
        }
        throw error;
      }
      session.workSnapshots?.acknowledgeSummary(telemetry);
      await session.workSnapshots?.acknowledge(
        response.acknowledgedSnapshotIds ?? [],
      );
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
      if (workSnapshots.length)
        log("info", "work_upload_completed", undefined, {
          acknowledgedSnapshotIds: response.acknowledgedSnapshotIds ?? [],
          rejectedSnapshotIds: response.rejectedSnapshotIds ?? [],
        });
      session.workFailures = 0;
      if (workSnapshots.length && !response.rejectedSnapshotIds?.length)
        session.workSnapshots?.setDeliveryFailed?.(false);
    }
  } catch (error) {
    session.workSnapshots?.setDeliveryFailed?.(true);
    session.flushRequested = true;
    log("warn", "work_delivery_failed", error);
    retry = isTransient(error) || (error.status === 410 && error.code === "UPLOAD_EXPIRED");
    retryAfter = error.retryAfter;
    if (error.status === 404 || error.status === 409) {
      session.ready = false;
      session.reconnecting = true;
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

async function disconnect({ silent = false, preserveSession = false } = {}) {
  const session = activeSession;
  if (disconnecting) return;
  if (!session) {
    if (!preserveSession) await clearEditorSession();
    return;
  }
  disconnecting = true;
  activeSession = null;
  if (!preserveSession) await clearEditorSession();

  for (const operation of session.agentToolOperations?.values() ?? [])
    operation.controller.abort();
  session.workAbort?.abort();
  for (const listener of session.workspaceListeners ?? []) listener.dispose();
  clearTimeout(session.timer);
  clearTimeout(session.heartbeatTimer);
  stopRealtimeSocket(session);
  updateStatus("연결 해제 중");

  try {
    await Promise.allSettled([
      Promise.resolve().then(() => session.screenShare?.close()),
      Promise.resolve().then(() => session.workSnapshots?.dispose()),
      session.flushPromise,
      session.heartbeatPromise,
    ]);
    // 좌석은 Chrome에서 관리하므로 VS Code는 편집기 연동만 중단한다.
    if (!session.revoked && !preserveSession)
      await sendRequest(session, "suspend", {}, { timeoutMs: 2500 });
  } catch (error) {
    log("warn", "disconnect_unconfirmed", error);
    if (!silent)
      vscode.window.showWarningMessage(
        "편집기 연결 해제를 확인하지 못했습니다. Chrome에서 연결 상태를 확인하세요.",
      );
  } finally {
    session.ready = false;
    session.sessionToken = null;
    disconnecting = false;
    log("info", "local_session_closed");
    updateStatus("미접속");
  }
}

function completeConnection(session) {
  activeSession = session;
  session.ready = true;
  session.workSharingAllowed = true;
  log("info", "session_connected");
  updateStatus(
    `연결됨 (${session.attendanceMode === "online" ? "온라인 " : ""}${session.seatNumber}번)`,
  );
  scheduleHeartbeat(session, Math.random() * 1000);
  watchCompanionWorkspace(session);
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

// 폴더 전환으로 개발 호스트가 재시작되면 일회용 티켓보다 저장된 세션을 우선한다.
async function connectDevelopmentSession(connectionIdentity) {
  try {
    const identity = parseConnectionIdentity(connectionIdentity, true);
    const saved = await secretStorage?.get(SESSION_STORAGE_KEY);
    if (saved) {
      const previous = parseConnectionIdentity(saved, true);
      if (previous.serverUrl === identity.serverUrl &&
          previous.clientId === identity.clientId &&
          previous.seatId === identity.seatId &&
          previous.runId === identity.runId) {
        await restoreEditorSession();
        if (activeSession) return;
      }
    }
  } catch (error) {
    log("warn", "development_session_restore_failed", error);
  }
  await connectFromChrome({ path: "/connect", query: connectionIdentity }, true);
}

function activate(context) {
  secretStorage = context.secrets;
  logChannel = vscode.window.createOutputChannel?.("Application Name");
  isDevelopmentHost =
    vscode.ExtensionMode !== undefined &&
    context.extensionMode === vscode.ExtensionMode.Development;
  logFilePath = undefined;
  storagePath = context.globalStorageUri?.fsPath;
  logEntries = [];
  if (context.globalStorageUri?.fsPath) {
    try {
      const directory = join(context.globalStorageUri.fsPath, "logs");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      logFilePath = join(
        directory,
        `extension-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}.json`,
      );
    } catch {
      /* 저장 위치를 만들 수 없어도 실시간 출력과 연결 기능은 유지한다. */
    }
  }
  log("info", "extension_activated", undefined, {
    transport: "fetch",
    ...connectionEnvironment(),
    workspaceTrusted: vscode.workspace.isTrusted,
    workspaceFolderCount: vscode.workspace.workspaceFolders?.length ?? 0,
    logFilePath,
  });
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
            handleUri: (uri) =>
              uri.path === "/share-screen"
                ? startScreenShare()
                : connectFromChrome(uri),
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
    vscode.commands.registerCommand("lectureControl.disconnect", () => {
      return disconnect();
    }),
  );
  // 좌석 등록 및 동의는 Chrome에서만 진행한다.
  updateStatus("Chrome 연결 대기");
  // 개발 호스트에 전달된 연결 정보는 한 번만 사용한다.
  if (isDevelopmentHost && process.env.LCT_DEV_CONNECTION) {
    const connectionIdentity = process.env.LCT_DEV_CONNECTION;
    delete process.env.LCT_DEV_CONNECTION;
    void connectDevelopmentSession(connectionIdentity);
  } else {
    void restoreEditorSession();
  }
}

async function deactivate() {
  await disconnect({ silent: true, preserveSession: true });
  clearTimeout(logWriteTimer);
  logWriteTimer = undefined;
  await flushLog();
}
module.exports = { activate, deactivate };
