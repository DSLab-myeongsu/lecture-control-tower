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
let helpStatusBar;
let requestingHelp = false;
let logChannel;
let logFilePath;
let storagePath;
let logEntries = [];
let logWriteTimer;
let logWriteQueue = Promise.resolve();
let sessionStore;
let installationIdentity;
// 한 VS Code 확장 호스트의 실행 수명에만 유효한 식별자.
const extensionHostId = randomUUID();
let persistenceWarningShown = false;
let pendingReleaseSession = null;
let hostRecoveryTimer = null;
let hostRecoveryDeadline = 0;
let deactivating = false;

function parseServerUrl(value) {
  const parsedUrl = new URL(value.trim());
  if (
    !["http:", "https:"].includes(parsedUrl.protocol) ||
    parsedUrl.pathname !== "/" ||
    parsedUrl.search ||
    parsedUrl.hash ||
    parsedUrl.username ||
    parsedUrl.password ||
    ["0.0.0.0", "[::]"].includes(parsedUrl.hostname)
  ) {
    throw new Error(
      "http://서버IP:3000 또는 https://서버도메인:3443 형식으로 입력하세요.",
    );
  }
  if (
    parsedUrl.protocol === "http:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(parsedUrl.hostname)
  )
    throw new Error("외부 서버에는 HTTPS 주소를 사용하세요.");
  return parsedUrl.origin;
}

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

function connectionErrorMessage(error) {
  const code = networkErrorCode(error);
  const descriptions = {
    FETCH_UNAVAILABLE:
      "현재 VS Code에서 Fetch API를 사용할 수 없습니다. VS Code를 업데이트하세요.",
    TLS_VERIFICATION_DISABLED:
      "NODE_TLS_REJECT_UNAUTHORIZED=0 설정을 제거하고 VS Code를 다시 시작하세요.",
    INVALID_JSON_RESPONSE:
      "서버가 JSON이 아닌 응답을 반환했습니다. 주소와 Tunnel 상태를 확인하세요.",
    UND_ERR_SOCKET:
      "HTTP 연결이 중간에 종료되었습니다. 서버 및 Tunnel 로그를 확인하세요.",
    ECONNREFUSED:
      "서버가 연결을 거부했습니다. 서버 실행 여부와 포트를 확인하세요.",
    ECONNRESET:
      "연결이 중간에 끊겼습니다. 서버 재시작 또는 네트워크 상태를 확인하세요.",
    ETIMEDOUT:
      "연결 시간이 초과되었습니다. 방화벽 및 외부 접속 경로를 확인하세요.",
    UND_ERR_CONNECT_TIMEOUT:
      "서버 접속 시간이 초과되었습니다. IP, 방화벽 및 VPN 연결을 확인하세요.",
    TimeoutError:
      "서버 응답 시간이 초과되었습니다. 주소와 네트워크 상태를 확인하세요.",
    ENOTFOUND: "서버 도메인을 찾지 못했습니다. 설정된 주소와 DNS를 확인하세요.",
    EAI_AGAIN: "DNS 조회에 실패했습니다. 네트워크 상태를 확인하세요.",
    SELF_SIGNED_CERT_IN_CHAIN:
      "신뢰되지 않는 TLS 인증서입니다. 관리자가 제공한 CA를 확인하세요.",
    DEPTH_ZERO_SELF_SIGNED_CERT: "자체 서명 인증서를 신뢰할 수 없습니다.",
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: "TLS 인증서 체인을 확인할 수 없습니다.",
    UNABLE_TO_GET_ISSUER_CERT_LOCALLY:
      "TLS 발급 기관을 신뢰할 수 없습니다. 확장 호스트의 시스템 CA 및 추가 CA 설정을 확인하세요.",
    ERR_TLS_CERT_ALTNAME_INVALID:
      "서버 주소와 TLS 인증서의 이름이 일치하지 않습니다.",
    CERT_HAS_EXPIRED: "TLS 인증서가 만료되었습니다.",
  };
  return descriptions[code] ? `${descriptions[code]} (${code})` : error.message;
}

async function checkServerHealth(serverUrl) {
  const response = await requestJson(`${serverUrl}/api/health`, {
    method: "GET",
    timeoutMs: 10000,
    onProgress: (stage, details) =>
      log("info", `health_${stage}`, undefined, details),
  });
  if (!response.ok) {
    const reason = {
      403: "Cloudflare Tunnel의 HTTPS 주소와 연결 포트(3001)를 확인하세요.",
      404: "올바른 Lecture Control 서버 주소인지 확인하세요.",
      502: "Cloudflare가 로컬 서버에 접속하지 못했습니다. 서버와 Tunnel 실행 상태를 확인하세요.",
      503: "Tunnel 또는 서버가 응답할 수 없는 상태입니다.",
      530: "Cloudflare Tunnel이 연결되지 않았습니다. 현재 발급된 주소를 확인하세요.",
    }[response.status];
    const error = new Error(
      `서버 상태 확인 실패: HTTP ${response.status}${reason ? ` · ${reason}` : ""}`,
    );
    error.status = response.status;
    error.diagnostic = response.diagnostic;
    throw error;
  }
  const health = await response.json();
  if (health?.ok !== true || health.service !== "lecture-control-tower")
    throw Object.assign(
      new Error("Lecture Control 서버의 정상 응답이 아닙니다."),
      { code: "UNEXPECTED_HEALTH_RESPONSE", diagnostic: response.diagnostic },
    );
  return health;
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
  if (
    action !== "connect" &&
    action !== "disconnect" &&
    action !== "suspend" &&
    action !== "heartbeat" &&
    !session.ready
  )
    throw Object.assign(Error("서버 재연결 대기 중"), {
      code: "SESSION_DISCONNECTED",
    });
  const body = { seatId: session.seatId, clientId: session.clientId, ...extra };
  if (Buffer.isBuffer(body.frame)) body.frame = body.frame.toString("base64");
  const id =
    action === "connect"
      ? (session.connectRequestId ??= randomUUID())
      : randomUUID();
  const binaryChunk =
    action === "work:chunk" &&
    session.binaryChunks &&
    Buffer.isBuffer(body.data);
  const headers = {
    "Content-Type": binaryChunk
      ? "application/octet-stream"
      : "application/json",
  };
  if (action === "connect") {
    // 입력값의 공백과 유니코드를 그대로 전달하도록 UTF-8 인코딩을 사용한다.
    headers["X-LCT-Access-Code-Base64"] = Buffer.from(
      session.accessCode,
      "utf8",
    ).toString("base64");
    if (session.sessionToken)
      headers.Authorization = `Bearer ${session.sessionToken}`;
  } else {
    Object.assign(headers, {
      Authorization: `Bearer ${session.sessionToken}`,
      "X-LCT-Seat-Id": session.seatId,
      "X-LCT-Client-Id": session.clientId,
      "X-LCT-Run-Id": session.runId,
    });
    if (session.extensionHostId)
      headers["X-LCT-Host-Id"] = session.extensionHostId;
  }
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
    ["heartbeat", "screen-share/frame", "disconnect", "suspend"].includes(
      action,
    )
      ? 1
      : 3,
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
      const response =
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
          : await requestJson(`${session.serverUrl}/api/student/${action}`, {
              method: "POST",
              headers,
              body: payload,
              timeoutMs: Math.min(
                timeoutMs,
                options.timeoutMs ?? Infinity,
                remainingMs,
              ),
              signal,
            });
      let data;
      try {
        data = await response.json();
      } catch (error) {
        if (response.ok) throw error;
      }
      if (!response.ok)
        throw Object.assign(
          new Error(
            action === "connect" && response.status === 409
              ? (data?.error ?? "이미 연결된 좌석입니다.")
              : action === "connect" && response.status === 400
                ? "배치도에 있는 좌석 번호를 입력하세요."
                : (data?.error ?? `서버 응답: ${response.status}`),
          ),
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
        (action !== "connect" && action !== "disconnect" && !session.ready)
      )
        throw error;
      const delay = retryDelay(attempt, error.retryAfter);
      if (delay >= (options.remainingMs?.() ?? Infinity)) throw error;
      await sleep(delay, undefined, { signal });
      if (
        action !== "connect" &&
        action !== "disconnect" &&
        (!session.ready || activeSession !== session)
      )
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
          void disconnect().then(() => {
            if (session.reauthenticationRequired && !deactivating)
              return connect();
          });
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
    if (!session.ready) {
      if (!session.companion) await register(session);
      if (activeSession !== session) return;
      session.ready = true;
      session.reconnecting = false;
      log("info", "connection_restored");
      queueFlush(session, true);
    }
    ensureRealtimeSocket(session);
    const helpRevision = session.helpRevision ?? 0;
    const heartbeatStartedAt = performance.now();
    const collector = session.workSnapshots;
    const workspaceReady = !session.companion || hasShareableWorkspace();
    const telemetry =
      session.heartbeatTelemetry && workspaceReady
        ? collector?.pendingSummary()
        : undefined;
    const state = await sendRequest(session, "heartbeat", {
      acknowledgedPing: session.acknowledgedPing,
      workSharingAllowed: workspaceReady && session.workSharingAllowed === true,
      ...(session.companion
        ? {
            helpCaptureReady:
              workspaceReady &&
              session.workSharingAllowed === true &&
              collector?.canCaptureHelp() === true,
          }
        : {}),
      telemetry,
    });
    if (
      telemetry &&
      state.telemetryAccepted === true &&
      session.workSnapshots === collector
    )
      collector.acknowledgeSummary(telemetry);
    session.heartbeatFailures = 0;
    if (
      activeSession === session &&
      helpRevision === (session.helpRevision ?? 0)
    ) {
      applyStudentState(session, state);
      if (session.companion)
        require("./network/floatingSession").captureFloatingHelp(
          session,
          state,
          log,
        );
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
    if (session.companion && [401, 403, 404, 409].includes(error.status)) {
      session.revoked = true;
      void disconnect();
      return;
    }
    if (session.companion && error.status === 410) {
      session.revoked = true;
      session.recoveryRejected = true;
      vscode.window.showWarningMessage(
        "플로팅 연결이 종료됐어요. 실습 도우미에서 다시 접속해 주세요.",
      );
    }
    session.ready = false;
    stopRealtimeSocket(session);
    for (const operation of session.agentToolOperations?.values() ?? [])
      operation.controller.abort();
    session.reconnecting = true;
    updateStatus("재연결 대기");
    // 일시적인 제어 채널 장애에서는 영상 연결을 유지한다. 인증 실패나
    // 세션 만료는 즉시 종료하며, 재등록 시 기존 공유 ID를 다시 검증한다.
    if (!isTransient(error)) void session.screenShare?.close();
    if (
      error.status === 400 ||
      error.status === 401 ||
      error.status === 403 ||
      (error.status === 409 &&
        ([
          "SERVER_RUN_CHANGED",
          "SEAT_RESERVED",
          "SEAT_OCCUPIED",
          "SEAT_LAYOUT_CHANGED",
          "LECTURE_CHANGED",
          "DEVICE_ALREADY_CONNECTED",
          "HOST_ALREADY_ACTIVE",
          "REGISTRATION_RETIRED",
        ].includes(error.code) ||
          error.message === "Seat already connected" ||
          error.message === "이미 연결된 좌석입니다."))
    ) {
      session.recoveryRejected = true;
      session.reauthenticationRequired = error.code === "SERVER_RUN_CHANGED";
      session.revoked = [
        "SERVER_RUN_CHANGED",
        "SESSION_REVOKED",
        "HOST_ALREADY_ACTIVE",
        "SESSION_AUTH_FAILED",
        "REGISTRATION_RETIRED",
      ].includes(error.code);
      vscode.window.showWarningMessage(
        error.code === "SESSION_REVOKED"
          ? "조교가 연결을 해제했습니다. 필요한 경우 LCT에서 직접 다시 연결하세요."
          : "기존 좌석에 재등록하지 못했습니다. LCT에서 다시 연결하세요.",
      );
    }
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
    !vscode.workspace.isTrusted ||
    (session.companion && !hasShareableWorkspace())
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
    vscode.workspace.isTrusted &&
    (!session.companion || hasShareableWorkspace());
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
  if (
    activeSession?.companion &&
    activeSession.floatingShare === true &&
    !activeSession.workSnapshots?.canCaptureHelp()
  ) {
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
        ? `${activeSession.lectureName || "Lecture Control Tower"}\n클릭하여 연결 해제`
        : "Lecture Control Tower\n클릭하여 연결";
  statusBar.accessibilityInformation = {
    label: `Lecture Control Tower: ${text}`,
  };
}

function updateHelpStatus(status, id = null) {
  if (activeSession) {
    activeSession.helpRequestId = id;
    activeSession.helpRequestStatus = status;
  }
  if (!helpStatusBar) return;
  if (activeSession?.attendanceMode === "online") {
    helpStatusBar.text = "$(comment-discussion) 질문하기";
    helpStatusBar.command = "lectureControl.askQuestion";
    helpStatusBar.backgroundColor = undefined;
    helpStatusBar.tooltip = "조교에게 질문을 보내거나 답변을 확인합니다.";
    helpStatusBar.accessibilityInformation = { label: "온라인 질의응답" };
    return;
  }
  const canCancel = status === "pending" || status === "in_progress";
  helpStatusBar.text =
    status === "pending"
      ? "$(bell-dot) 지원 대기 중 · 취소"
      : status === "in_progress"
        ? "$(person) 지원 중 · 취소"
        : "$(bell) 조교 호출";

  helpStatusBar.backgroundColor =
    status === "pending" && vscode.ThemeColor
      ? new vscode.ThemeColor("statusBarItem.warningBackground")
      : undefined;
  helpStatusBar.command = canCancel
    ? "lectureControl.cancelHelp"
    : "lectureControl.requestHelp";
  helpStatusBar.tooltip =
    status === "pending"
      ? "조교 호출 접수 완료\n지원 대기 중 · 클릭하여 호출 취소"
      : status === "in_progress"
        ? "조교가 지원 중입니다.\n클릭하여 호출 취소"
        : "조교에게 지원을 요청합니다.";
  helpStatusBar.accessibilityInformation = {
    label:
      status === "pending"
        ? "지원 대기 중, 조교 호출 취소"
        : status === "in_progress"
          ? "지원 중, 조교 호출 취소"
          : "조교 호출",
  };
}

// 온라인 질문은 조교 호출과 독립적으로 전송하고 본인 답변만 조회한다.
async function askQuestion() {
  const session = activeSession;
  if (!session || session.attendanceMode !== "online")
    return vscode.window.showWarningMessage(
      "온라인 수강생 연결에서만 질문할 수 있습니다.",
    );
  const choice = await vscode.window.showQuickPick(
    ["질문 보내기", "내 질문 및 답변 확인"],
    { title: "온라인 질의응답" },
  );
  if (!choice || activeSession !== session) return;
  try {
    if (choice === "질문 보내기") {
      const text = await vscode.window.showInputBox({
        title: "조교에게 질문",
        prompt: "질문 내용을 입력하세요 (최대 1000자)",
        ignoreFocusOut: true,
        validateInput: (value) =>
          !value.trim() || value.trim().length > 1000
            ? "1~1000자로 입력하세요."
            : null,
      });
      if (!text || activeSession !== session) return;
      const pending = session.pendingQuestion;
      const requestId =
        pending?.text === text.trim() ? pending.requestId : randomUUID();
      session.pendingQuestion = { text: text.trim(), requestId };
      await sendRequest(session, "questions/send", { text, requestId });
      session.pendingQuestion = null;
      if (activeSession === session)
        vscode.window.showInformationMessage(
          "질문이 전송되었습니다. 답변이 등록되면 알려드립니다.",
        );
    } else {
      await showQuestions(session);
    }
  } catch (error) {
    if (activeSession === session)
      vscode.window.showErrorMessage(`질의응답 실패: ${error.message}`);
  }
}

async function showQuestions(session = activeSession) {
  if (
    !session ||
    session !== activeSession ||
    session.attendanceMode !== "online"
  )
    return;
  const { questions } = await sendRequest(session, "questions/list");
  if (activeSession !== session) return;
  if (!questions.length)
    return vscode.window.showInformationMessage("보낸 질문이 없습니다.");
  const items = questions.map((question) => ({
    label: question.text,
    description: question.answeredAt ? "답변 완료" : "답변 대기",
    detail: question.answer ?? "아직 답변이 없습니다.",
    question,
  }));
  const selected = await vscode.window.showQuickPick(items, {
    title: "내 질문 및 답변",
    matchOnDetail: true,
  });
  if (selected && activeSession === session)
    await vscode.window.showInformationMessage(selected.question.text, {
      modal: true,
      detail: selected.question.answer ?? "아직 답변이 없습니다.",
    });
}

async function requestHelp() {
  const session = activeSession;
  if (!session || requestingHelp) return;
  if (session.attendanceMode === "online")
    return vscode.window.showWarningMessage(
      "온라인 수강생은 질문하기 기능을 이용하세요.",
    );
  requestingHelp = true;
  session.helpRevision = (session.helpRevision ?? 0) + 1;
  try {
    // 호출 버튼을 누른 시점의 실습 상태를 네트워크 응답 전에 확보한다.
    const snapshotId = session.workSnapshots?.captureHelpRequest();
    const { request } = await sendRequest(session, "help-request", {
      snapshotId,
    });
    if (activeSession !== session) return;
    updateHelpStatus(request.status, request.id);
    log("info", "help_requested");
    if (!snapshotId)
      vscode.window.showWarningMessage(
        "조교 호출은 접수되었으나 호출 시점의 실습 정보는 확보하지 못했습니다.",
      );
    vscode.window.showInformationMessage(
      request.status === "in_progress"
        ? "조교가 지원 중입니다."
        : "조교 호출이 접수되었습니다.",
    );
  } catch (error) {
    log("warn", "help_request_failed", error);
    vscode.window.showErrorMessage(`조교 호출 실패: ${error.message}`);
  } finally {
    requestingHelp = false;
    session.helpRevision++;
  }
}

async function cancelHelp() {
  const session = activeSession;
  if (
    !session ||
    session.attendanceMode === "online" ||
    requestingHelp ||
    !session.helpRequestId
  )
    return;
  const id = session.helpRequestId;
  requestingHelp = true;
  session.helpRevision = (session.helpRevision ?? 0) + 1;
  try {
    await sendRequest(session, "help-cancel", { id });
    if (activeSession !== session) return;
    updateHelpStatus(null);
    log("info", "help_cancelled");
    vscode.window.showInformationMessage("조교 호출이 취소되었습니다.");
  } catch (error) {
    log("warn", "help_cancel_failed", error);
    if (activeSession === session)
      vscode.window.showErrorMessage(`호출 취소 실패: ${error.message}`);
  } finally {
    requestingHelp = false;
    session.helpRevision++;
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
  if (
    activeSession !== session ||
    (session.companion && !hasShareableWorkspace())
  )
    return;
  session.workSnapshots =
    require("./capture/workSnapshots").createWorkSnapshots({
      logger: log,
      deliveryQueue,
      shareEnvironment: session.companion && session.floatingShare === true,
      liveUpdates: session.companion && session.floatingShare === true,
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

// 인증 정보는 VS Code SecretStorage에만 저장한다. 저장 실패 시 현재 접속은 유지한다.
async function rememberSession(session, options) {
  if (!sessionStore) return;
  try {
    await sessionStore.save(session, options);
  } catch (error) {
    log("warn", "session_storage_failed", undefined, { errorType: error.name });
    if (!persistenceWarningShown) {
      persistenceWarningShown = true;
      vscode.window.showWarningMessage(
        "보안 저장소를 사용할 수 없어 VS Code 재실행 시 접속 정보를 복구하지 못할 수 있습니다.",
      );
    }
  }
}

async function forgetSession(clientId, expectedHostId = extensionHostId) {
  try {
    await sessionStore?.clear(clientId, expectedHostId);
  } catch (error) {
    log("warn", "session_storage_delete_failed", undefined, {
      errorType: error.name,
    });
    vscode.window.showWarningMessage(
      "저장된 접속 정보를 삭제하지 못했습니다. VS Code 보안 저장소를 확인하세요.",
    );
  }
}

async function register(session, { resetConsent = false } = {}) {
  const previousRun = session.runId;
  const previousSeat = session.seatId;
  session.connectRequestId ??= randomUUID();
  if (!session.sessionToken && !session.restoring)
    await rememberSession(session, { pending: true });
  const response = await sendRequest(session, "connect", {
    extensionHostId: session.extensionHostId,
    seatNumber: session.seatNumber,
    attendanceMode: session.attendanceMode,
    deviceId: session.deviceId,
    resetConsent,
    lectureId: session.lectureId,
    runId: session.runId,
    layoutGeneration: session.layoutGeneration,
  });
  const nextLectureId =
    typeof response.lectureId === "string" &&
    response.lectureId.trim().length > 0 &&
    response.lectureId.length <= 100
      ? response.lectureId
      : null;
  if (
    typeof response.sessionToken !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(response.sessionToken)
  )
    throw Error(
      "서버가 유효한 세션 토큰을 발급하지 않았습니다. 서버를 업데이트하세요.",
    );
  const nextLayoutGeneration =
    typeof response.layoutGeneration === "string"
      ? response.layoutGeneration
      : undefined;
  const scopeChanged =
    session.layoutGeneration !== nextLayoutGeneration ||
    session.sessionToken !== response.sessionToken ||
    previousRun !== response.runId ||
    previousSeat !== response.seatId ||
    session.lectureId !== nextLectureId;
  const previousCollector = session.workSnapshots;
  if (scopeChanged) stopRealtimeSocket(session);
  // 서버가 기존 공유를 확인할 수 없다면 이전 화면을 새 세션으로 이어 붙이지 않는다.
  if (
    session.screenShare &&
    (scopeChanged ||
      (session.screenShare.shareId &&
        session.screenShare.shareId !== response.screenShareId))
  )
    await session.screenShare.close();
  if (previousCollector && scopeChanged) {
    // 세션 식별자를 변경하기 전에 기존 업로드를 중단한다.
    session.ready = false;
    session.workAbort?.abort();
    for (const operation of session.agentToolOperations?.values() ?? [])
      operation.controller.abort();
    session.lastAgentToolId = null;
    clearTimeout(session.timer);
    session.timer = null;
    await session.flushPromise?.catch(() => {});
    await previousCollector.dispose();
    session.workSnapshots = null;
    session.workAbort = new AbortController();
    session.acknowledgedPing = null;
    session.workFailures = 0;
  }
  session.restoring = false;
  // 성공한 등록 요청과 다음 인수 요청을 구분한다. 다음 ID는 확정 토큰과 함께 저장한다.
  // 응답 유실 시에는 이전 저장 기록의 ID를 재사용하므로 폐기된 토큰만 남는 상황을 방지한다.
  if (
    session.sessionToken !== response.sessionToken ||
    !session.nextConnectRequestId ||
    session.connectRequestId === session.nextConnectRequestId
  ) {
    session.nextConnectRequestId = randomUUID();
  }
  session.sessionToken = response.sessionToken;
  session.seatId = response.seatId;
  session.runId = response.runId;
  session.lectureId = nextLectureId;
  session.lectureName = response.lectureName;
  session.layoutGeneration = nextLayoutGeneration;
  session.binaryChunks = response.binaryChunks === true;
  session.heartbeatPingAck = response.heartbeatPingAck === true;
  session.heartbeatTelemetry = response.heartbeatTelemetry === true;
  if (scopeChanged) {
    session.acknowledgedPing = null;
    session.lastShareInvite = null;
  }
  if (previousRun !== session.runId || previousSeat !== session.seatId)
    session.questionReplyCount = 0;
  session.seatNumber = response.seatNumber;
  await rememberSession(session);
  if (
    session.workSharingAllowed &&
    !session.workSnapshots &&
    activeSession === session
  )
    await attachWorkCollector(session);
}

function applyStudentState(session, state) {
  if (activeSession !== session) return;
  session.seatNumber = state.seatNumber ?? session.seatNumber;
  if (typeof state.lectureName === "string")
    session.lectureName = state.lectureName;
  updateStatus(
    `연결됨 (${session.attendanceMode === "online" ? "온라인 " : ""}${session.seatNumber}번)`,
  );
  if (!requestingHelp)
    updateHelpStatus(state.helpRequestStatus, state.activeHelpRequestId);
  if (
    session.attendanceMode === "online" &&
    Number.isInteger(state.questionReplyCount)
  ) {
    const previousCount = session.questionReplyCount ?? 0;
    session.questionReplyCount = state.questionReplyCount;
    if (state.questionReplyCount > previousCount) {
      void vscode.window
        .showInformationMessage(
          `조교가 질문 ${state.questionReplyCount - previousCount}건에 답변했습니다.`,
          "답변 확인",
        )
        .then((choice) => {
          if (choice === "답변 확인" && activeSession === session)
            return showQuestions(session);
        })
        .catch((error) => {
          if (activeSession === session)
            vscode.window.showErrorMessage(`답변 조회 실패: ${error.message}`);
        });
    }
  }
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
    (session.companion && !hasShareableWorkspace())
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
        (session.companion && !hasShareableWorkspace())
      )
        break;
      if (!session.flushRequested && !telemetry && !workSnapshots.length) break;
      session.flushRequested = false;
      let response;
      try {
        response = await deliverWork(session, workSnapshots, telemetry);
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
    retry = isTransient(error) || error.status === 410;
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

// 서버가 좌석 반납을 확인하기 전에는 재접속 자격 증명을 지우지 않는다.
function pendingReleaseRecord(session) {
  const {
    serverUrl,
    seatId,
    seatNumber,
    attendanceMode,
    clientId,
    deviceId,
    extensionHostId,
    accessCode,
    sessionToken,
    connectRequestId,
    nextConnectRequestId,
    runId,
    lectureId,
    layoutGeneration,
  } = session;
  return {
    serverUrl,
    seatId,
    seatNumber,
    attendanceMode,
    clientId,
    deviceId,
    extensionHostId,
    accessCode,
    sessionToken,
    connectRequestId,
    nextConnectRequestId,
    runId,
    lectureId,
    layoutGeneration,
    releasePending: true,
  };
}
async function releaseSavedSession(session) {
  if (!session.seatId || !session.sessionToken) return;
  try {
    await sendRequest(session, "disconnect", {}, { timeoutMs: 5000 });
  } catch (error) {
    // 해당 세션이 이미 없거나 다른 세션으로 교체되었다면 이전 좌석을 다시 점유하지 않는다.
    if (
      error.status === 404 ||
      [
        "SERVER_RUN_CHANGED",
        "SESSION_REVOKED",
        "SESSION_AUTH_FAILED",
        "HOST_ALREADY_ACTIVE",
      ].includes(error.code)
    )
      return;
    throw error;
  }
}
async function confirmPendingRelease(saved) {
  pendingReleaseSession = pendingReleaseRecord(saved);
  await rememberSession(pendingReleaseSession);
  updateStatus("이전 좌석 반납 중");
  try {
    await releaseSavedSession(pendingReleaseSession);
  } catch (error) {
    log("warn", "disconnect_unconfirmed", error);
    updateStatus("좌석 반납 대기");
    const choice = await vscode.window.showWarningMessage(
      "이전 좌석의 연결 해제를 확인하지 못했습니다. 다음 Connect에서 다시 시도할 수 있습니다. 기록을 삭제하면 조교가 좌석을 해제하거나 예약 시간이 만료될 때까지 접속이 제한될 수 있습니다.",
      "나중에 재시도",
      "기록 삭제 후 새 연결",
    );
    if (choice !== "기록 삭제 후 새 연결") return false;
  }
  await forgetSession(saved.clientId, saved.extensionHostId ?? null);
  pendingReleaseSession = null;
  updateStatus("미접속");
  return true;
}

async function disconnect({ preserveResume = false } = {}) {
  const session = activeSession;
  if (!session || disconnecting) return;
  disconnecting = true;
  activeSession = null;
  const releaseRequested =
    !session.companion && !preserveResume && !session.revoked;
  if (releaseRequested) {
    // 먼저 의도를 저장한다. 여기서 VS Code가 종료되어도 다음 실행은 복구 대신 해제를 수행한다.
    session.releasePending = true;
    pendingReleaseSession = pendingReleaseRecord(session);
    await rememberSession(pendingReleaseSession);
  }
  for (const operation of session.agentToolOperations?.values() ?? [])
    operation.controller.abort();
  session.workAbort?.abort();
  for (const listener of session.workspaceListeners ?? []) listener.dispose();
  clearTimeout(session.timer);
  clearTimeout(session.heartbeatTimer);
  stopRealtimeSocket(session);
  updateStatus("연결 해제 중");
  helpStatusBar?.hide();
  let releaseConfirmed = !releaseRequested;
  try {
    await Promise.allSettled([
      Promise.resolve().then(() => session.screenShare?.close()),
      Promise.resolve().then(() => session.workSnapshots?.dispose()),
      session.flushPromise,
      session.heartbeatPromise,
    ]);
    if (releaseRequested) {
      // 재등록 요청이 진행 중이었다면 최종 발급된 토큰으로 기존 좌석을 반납한다.
      pendingReleaseSession = pendingReleaseRecord(session);
      await rememberSession(pendingReleaseSession);
      await releaseSavedSession(pendingReleaseSession);
      releaseConfirmed = true;
    } else if (session.companion && !session.revoked) {
      await sendRequest(session, "suspend", {}, { timeoutMs: 2500 });
    } else if (preserveResume && session.seatId && !session.revoked) {
      await sendRequest(session, "suspend", {}, { timeoutMs: 2500 });
    }
  } catch (error) {
    log("warn", "disconnect_unconfirmed", error);
    if (!preserveResume)
      vscode.window.showWarningMessage(
        "좌석 반납을 확인하지 못했습니다. 인증 정보를 유지하며 다음 Connect 또는 VS Code 실행 시 다시 반납을 시도합니다.",
      );
  } finally {
    if (!session.companion && !preserveResume && releaseConfirmed) {
      await forgetSession(session.clientId);
      pendingReleaseSession = null;
    }
    session.ready = false;
    session.accessCode = null;
    session.sessionToken = null;
    disconnecting = false;
    log("info", "local_session_closed");
    updateStatus(
      !preserveResume && !releaseConfirmed ? "좌석 반납 대기" : "미접속",
    );
  }
}

async function completeConnection(session) {
  activeSession = session;
  session.ready = true;
  log("info", "session_connected");
  updateHelpStatus(null);
  helpStatusBar.show();
  updateStatus(
    `연결됨 (${session.attendanceMode === "online" ? "온라인 " : ""}${session.seatNumber}번)`,
  );
  scheduleHeartbeat(session, Math.random() * 1000);
  const pairedConsent = session.companion && session.floatingShare === true;
  if (pairedConsent) {
    session.workSharingAllowed = true;
    session.aiAnalysisAllowed = session.floatingAi === true;
    watchCompanionWorkspace(session);
    return;
  }
  const shareChoice = await vscode.window.showInformationMessage(
    "최초 연결·저장·오류 발생·조교 호출(플로팅 포함) 시 실습 코드, 파일 목록, 노트북, 실행 로그 및 오류를 조교 서버에 전송·저장합니다. 미전송·거부 데이터는 로컬에도 보관되며 재전송될 수 있습니다. 민감정보에 유의하세요. 미동의 시에도 조교 호출·질문은 가능합니다.",
    { modal: true },
    "작업 정보 공유",
    "연결만 유지",
  );
  if (activeSession === session && shareChoice === "작업 정보 공유") {
    const aiChoice = await vscode.window.showInformationMessage(
      "AI 기반 오류 원인 분석을 위해 관련 실습 정보를 외부 AI 서비스(OpenRouter 및 모델 제공업체)에 전송하고, 분석 결과를 조교 서버에 저장합니다. 외부 AI 분석에 동의하십니까?",
      { modal: true },
      "외부 AI 분석 동의",
      "로컬 공유만 유지",
    );
    if (activeSession !== session) return;
    session.aiAnalysisAllowed = aiChoice === "외부 AI 분석 동의";
    session.workSharingAllowed = true;
    await attachWorkCollector(session);
    queueFlush(session, true);
    requestHeartbeat(session, 0);
    updateStatus(
      `연결됨 (${session.attendanceMode === "online" ? "온라인 " : ""}${session.seatNumber}번)`,
    );
  } else if (activeSession === session) {
    log("info", "work_sharing_disabled", undefined, {
      reason: "sharing_not_granted",
    });
  }
  if (activeSession !== session) return;
  vscode.window.showInformationMessage(
    `Lecture Control 연결 완료: ${session.attendanceMode === "online" ? "온라인 " : ""}${session.seatNumber}번 좌석`,
  );
}

// 이전 창이 비정상 종료되었을 때 서버의 30초 응답 만료를 기다려 자동 복구한다.
function scheduleHostRecovery() {
  if (deactivating || hostRecoveryTimer || activeSession) return;
  if (!hostRecoveryDeadline) {
    hostRecoveryDeadline = Date.now() + 45_000;
    vscode.window.showInformationMessage(
      "다른 VS Code 창이 연결 중이거나 이전 창이 종료되는 중입니다. 잠시 자동 재접속을 시도합니다.",
    );
  }
  if (Date.now() >= hostRecoveryDeadline) {
    hostRecoveryDeadline = 0;
    updateStatus("미접속");
    vscode.window.showInformationMessage(
      "다른 VS Code 창의 연결이 유지되고 있습니다. 해당 창을 종료한 후 Connect를 실행하세요.",
    );
    return;
  }
  updateStatus("이전 창 연결 종료 대기");
  hostRecoveryTimer = setTimeout(async () => {
    hostRecoveryTimer = null;
    if (deactivating || activeSession || disconnecting || connecting) return;
    connecting = true;
    try {
      await restoreSavedConnection();
    } catch (error) {
      log("warn", "saved_connection_retry_failed", error);
    } finally {
      connecting = false;
    }
  }, 3000);
}

// 등록 요청의 응답 유실 또는 확장 호스트 재실행 시 기존 인증 정보로 먼저 복구한다.
async function restoreSavedConnection() {
  if (!sessionStore && !pendingReleaseSession) return false;
  let saved;
  try {
    saved = pendingReleaseSession ?? (await sessionStore?.load());
  } catch (error) {
    log("warn", "session_storage_read_failed", undefined, {
      errorType: error.name,
    });
    return false;
  }
  if (!saved) {
    hostRecoveryDeadline = 0;
    return false;
  }
  try {
    const serverUrl = parseServerUrl(saved.serverUrl);
    if (
      saved.deviceId !==
      require("./network/sessionPersistence").deviceIdFor(installationIdentity)
    ) {
      await forgetSession(saved.clientId, saved.extensionHostId ?? null);
      pendingReleaseSession = null;
      return false;
    }
    if (saved.releasePending) return !(await confirmPendingRelease(saved));
    const session = {
      ...saved,
      serverUrl,
      extensionHostId,
      restoring: true,
      // 응답을 확인하기 전에는 저장된 복구 ID를 소비하지 않는다. 새 창에서도 같은 등록 요청으로 재시도한다.
      connectRequestId:
        require("./network/sessionPersistence").recoveryRequestIdFor(saved),
      ready: false,
      acknowledgedPing: null,
      timer: null,
      workAbort: new AbortController(),
    };
    updateStatus("이전 연결 복구 중");
    const health = await checkServerHealth(serverUrl);
    // 실행 ID가 없는 구버전 임시 기록도 자동 인증하지 않는다.
    if (!saved.runId || saved.runId !== health.runId) {
      await forgetSession(saved.clientId, saved.extensionHostId ?? null);
      pendingReleaseSession = null;
      return false;
    }
    await register(session, { resetConsent: true });
    hostRecoveryDeadline = 0;
    await completeConnection(session);
    return true;
  } catch (error) {
    if (activeSession) throw error;
    log("warn", "saved_connection_failed", error);
    updateStatus("미접속");
    if (error.code === "HOST_ALREADY_ACTIVE") {
      // 다른 창의 저장 자격 증명과 서버 세션을 절대 삭제하지 않는다.
      scheduleHostRecovery();
      return true;
    }
    hostRecoveryDeadline = 0;
    if (error.code === "SERVER_RUN_CHANGED") {
      await forgetSession(saved.clientId, saved.extensionHostId ?? null);
      pendingReleaseSession = null;
      return false;
    }
    const choice = await vscode.window.showWarningMessage(
      `이전 연결 복구 실패: ${connectionErrorMessage(error)}`,
      "새 연결",
      "나중에 재시도",
    );
    if (choice === "새 연결") {
      // 새로운 좌석 등록 전에 이전 좌석 반납을 확인한다. 저장된 이전 호스트의 자격 증명 사용.
      if (
        saved.sessionToken &&
        saved.seatId &&
        ![
          "SESSION_AUTH_FAILED",
          "SESSION_REVOKED",
          "LECTURE_CHANGED",
          "SEAT_LAYOUT_CHANGED",
          "REGISTRATION_RETIRED",
        ].includes(error.code)
      ) {
        return !(await confirmPendingRelease(saved));
      }
      await forgetSession(saved.clientId, saved.extensionHostId ?? null);
      pendingReleaseSession = null;
      return false;
    }
    // 취소 시 인증 정보를 지우지 않아 다음 Connect에서 복구할 수 있다.
    return true;
  }
}

async function connect(automatic = false) {
  if (connecting || disconnecting) return;
  if (!automatic && vscode.workspace.isTrusted === false) {
    updateStatus("실습 폴더 신뢰 필요");
    return;
  }
  if (activeSession) {
    vscode.window.showInformationMessage(
      "이미 연결 중입니다. 좌석을 변경하려면 먼저 Disconnect를 실행하세요.",
    );
    return;
  }
  clearTimeout(hostRecoveryTimer);
  hostRecoveryTimer = null;
  hostRecoveryDeadline = 0;
  connecting = true;
  let serverUrl;
  let connectionStage = "address";
  try {
    // 배포 담당자가 지정한 주소로 연결하며 수강생에게 주소를 요청하지 않는다.
    const configuredUrl = vscode.workspace
      .getConfiguration("lectureControl")
      .get("serverUrl", "");
    serverUrl = parseServerUrl(configuredUrl || "http://127.0.0.1:3000");
    if (process.platform === "win32" && !vscode.env.remoteName) {
      const {
        findFloating,
        pairFloating,
      } = require("./network/floatingSession");
      const ticket = await findFloating(serverUrl);
      if (ticket) {
        if (automatic && !ticket.automatic) return;
        const choice = ticket.automatic
          ? "연결하기"
          : await vscode.window.showInformationMessage(
              "실습 도우미의 " +
                (ticket.seatId.startsWith("online-") ? "온라인 " : "현장 ") +
                ticket.seatNumber +
                "번에 VS Code를 연결할까요?",
              { modal: true },
              "연결하기",
            );
        if (choice !== "연결하기") return;
        const paired = await pairFloating(serverUrl, ticket, extensionHostId);
        await completeConnection(paired);
        return;
      }
    }
    if (automatic) return;
    if (await restoreSavedConnection()) return;
    const attendance = await vscode.window.showQuickPick(
      ["현장 수강생", "온라인 수강생"],
      { title: "수강 방식 선택", ignoreFocusOut: true },
    );
    if (!attendance) return;
    const attendanceMode = attendance === "온라인 수강생" ? "online" : "onsite";
    const promptSeatNumber = () =>
      vscode.window.showInputBox({
        title: "Lecture Control Tower · 좌석 연결",
        prompt:
          attendanceMode === "online"
            ? "온라인 좌석 배치도에 표시된 번호 (1~100, 조교 안내)"
            : "좌석 배치도에 표시된 좌석 번호",
        ignoreFocusOut: true,
        placeHolder: "예: 1 또는 01",
        validateInput: (value) =>
          /^\d{1,9}$/.test(value.trim()) &&
          Number(value.trim()) > 0 &&
          (attendanceMode !== "online" || Number(value.trim()) <= 100)
            ? null
            : "좌석 번호를 숫자로 입력하세요.",
      });
    const enteredSeatNumber = await promptSeatNumber();
    if (!enteredSeatNumber) return;
    const session = {
      serverUrl,
      attendanceMode,
      seatNumber: Number(enteredSeatNumber.trim()),
      clientId: randomUUID(),
      deviceId: require("./network/sessionPersistence").deviceIdFor(
        installationIdentity,
      ),
      extensionHostId,
      connectRequestId: randomUUID(),
      acknowledgedPing: null,
      timer: null,
      workAbort: new AbortController(),
    };
    connectionStage = "health";
    updateStatus("서버 확인 중");
    log("info", "health_check_started", undefined, { serverUrl });
    session.runId = (await checkServerHealth(serverUrl)).runId;
    log("info", "health_check_succeeded", undefined, { serverUrl });
    connectionStage = "registration";
    const promptAccessCode = () =>
      vscode.window.showInputBox({
        title: "Lecture Control Tower · 공통 접속 코드",
        prompt: "조교가 안내한 강의 공통 접속 코드를 입력하세요.",
        password: true,
        ignoreFocusOut: true,
        validateInput: (value) =>
          value.length > 0 ? null : "접속 코드를 입력하세요.",
      });
    const initialAccessCode = await promptAccessCode();
    if (!initialAccessCode) {
      updateStatus("미접속");
      return;
    }
    // 잘못된 좌석/코드는 서버 주소 선택부터 반복하지 않는다.
    session.accessCode = initialAccessCode;
    for (;;) {
      updateStatus("좌석 등록 중");
      log("info", "registration_started", undefined, { serverUrl });
      try {
        await register(session);
        break;
      } catch (error) {
        if (![400, 401, 409].includes(error.status)) throw error;
        // 확정적으로 거절된 등록 정보는 복구 대상으로 남기지 않는다.
        await forgetSession(session.clientId);
        session.connectRequestId = randomUUID();
        updateStatus("좌석 등록 대기");
        vscode.window.showWarningMessage(connectionErrorMessage(error));
        if (
          ["DEVICE_ALREADY_CONNECTED", "HOST_ALREADY_ACTIVE"].includes(
            error.code,
          )
        ) {
          updateStatus("미접속");
          return;
        }
        if (error.code === "SERVER_RUN_CHANGED") {
          session.runId = (await checkServerHealth(serverUrl)).runId;
          const nextAccessCode = await promptAccessCode();
          if (!nextAccessCode) {
            updateStatus("미접속");
            return;
          }
          session.accessCode = nextAccessCode;
          continue;
        }
        if (error.status !== 401) {
          const nextSeatNumber = await promptSeatNumber();
          if (!nextSeatNumber) {
            updateStatus("미접속");
            return;
          }
          session.seatNumber = Number(nextSeatNumber.trim());
        }
        // 좌석 선택과 별개로 잘못된 공통 접속 코드만 다시 입력한다.
        if (error.status === 401) {
          const nextAccessCode = await promptAccessCode();
          if (!nextAccessCode) {
            updateStatus("미접속");
            return;
          }
          session.accessCode = nextAccessCode;
        }
      }
    }
    connectionStage = "sharing";
    await completeConnection(session);
  } catch (error) {
    const stageLabel = {
      address: "주소 확인",
      health: "서버 상태 확인",
      registration: "좌석 등록",
      sharing: "작업 공유 초기화",
    }[connectionStage];
    log("warn", "connect_failed", error, {
      stage: connectionStage,
      ...(serverUrl ? { serverUrl } : {}),
      ...(error instanceof TypeError ? { stack: error.stack } : {}),
    });
    if (!activeSession) {
      updateStatus("미접속");
    }
    if (automatic) {
      if (activeSession?.companion) void disconnect();
      return;
    }
    logChannel?.show?.(true);
    vscode.window.showErrorMessage(
      `Lecture Control ${stageLabel} 실패${serverUrl ? ` (${serverUrl})` : ""}: ${connectionErrorMessage(error)}`,
    );
  } finally {
    connecting = false;
  }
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

let autoPaused = false;
function activate(context) {
  logChannel = vscode.window.createOutputChannel?.("Lecture Control Tower");
  const { createSessionStore } = require("./network/sessionPersistence");
  installationIdentity = vscode.env?.machineId || randomUUID();
  sessionStore = context.secrets
    ? createSessionStore(context.secrets)
    : undefined;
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
  helpStatusBar = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    99,
  );
  helpStatusBar.command = "lectureControl.requestHelp";
  updateHelpStatus(null);
  context.subscriptions.push(
    statusBar,
    helpStatusBar,
    vscode.commands.registerCommand("lectureControl.requestHelp", () => {
      if (!activeSession)
        return vscode.window.showWarningMessage(
          "먼저 Lecture Control: Connect를 실행하세요.",
        );
      return requestHelp();
    }),
    vscode.commands.registerCommand("lectureControl.cancelHelp", cancelHelp),
    vscode.commands.registerCommand("lectureControl.askQuestion", askQuestion),
    vscode.commands.registerCommand(
      "lectureControl.shareScreen",
      startScreenShare,
    ),
    vscode.commands.registerCommand("lectureControl.stopScreenShare", () =>
      activeSession?.screenShare?.close(),
    ),
    vscode.commands.registerCommand("lectureControl.connect", () => {
      autoPaused = false;
      return connect();
    }),
    vscode.commands.registerCommand("lectureControl.disconnect", () => {
      autoPaused = true;
      return disconnect();
    }),
  );
  const floatingAuto = vscode.workspace
    .getConfiguration("lectureControl")
    .get("floatingAuto", false);
  if (
    process.platform === "win32" &&
    !vscode.env?.remoteName &&
    floatingAuto === true
  ) {
    const tryPair = () => {
      if (
        deactivating ||
        activeSession ||
        connecting ||
        disconnecting ||
        autoPaused
      )
        return;
      updateStatus("플로팅 로그인 대기");
      if (vscode.window.state?.focused !== false) void connect(true);
    };
    const timer = setInterval(tryPair, 1800);
    context.subscriptions.push({ dispose: () => clearInterval(timer) });
    const onTrust = vscode.workspace.onDidGrantWorkspaceTrust?.(tryPair);
    if (onTrust) context.subscriptions.push(onTrust);
    const onFocus = vscode.window.onDidChangeWindowState?.(({ focused }) => {
      if (focused) tryPair();
    });
    if (onFocus) context.subscriptions.push(onFocus);
    tryPair();
    return;
  }
  // 빈 개발 호스트에서는 실습 폴더를 열기 전 연결 절차를 시작하지 않는다.
  // 폴더를 열면 VS Code가 확장 호스트를 다시 시작하고 일반 연결 절차를 실행한다.
  const isDevelopmentHost =
    vscode.ExtensionMode !== undefined &&
    context.extensionMode === vscode.ExtensionMode.Development;
  if (isDevelopmentHost && !vscode.workspace.workspaceFolders?.length) {
    log("info", "development_workspace_pending");
    return;
  }
  // onStartupFinished 이후 실행하며 Python/Jupyter의 초기화와 독립적으로 동작한다.
  if (vscode.workspace.isTrusted === false) {
    updateStatus("실습 폴더 신뢰 필요");
    const onTrust = vscode.workspace.onDidGrantWorkspaceTrust?.(
      () => void connect(),
    );
    if (onTrust) context.subscriptions.push(onTrust);
    return;
  }
  void connect();
}

async function deactivate() {
  deactivating = true;
  clearTimeout(hostRecoveryTimer);
  hostRecoveryTimer = null;
  await disconnect({ preserveResume: true });
  clearTimeout(logWriteTimer);
  logWriteTimer = undefined;
  await flushLog();
}
module.exports = { activate, deactivate };
