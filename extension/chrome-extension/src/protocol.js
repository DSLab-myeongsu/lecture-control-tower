export function normalizeServer(value) {
  const url = new URL(value.trim());
  if (
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(url.hostname))
    )
  )
    throw Error(
      "외부 서버는 HTTPS, 로컬 서버는 localhost 또는 127.0.0.1 주소를 사용하세요.",
    );
  return url.origin;
}

export function hostPermission(serverUrl) {
  const url = new URL(normalizeServer(serverUrl));
  return { origins: [`${url.protocol}//${url.hostname}/*`] };
}

export async function post(
  session,
  action,
  body = {},
  requestId = crypto.randomUUID(),
  code,
  request = fetch,
) {
  const headers = { "Content-Type": "application/json" };
  const packet = {
    id: requestId,
    clientId: session.clientId,
    body: { ...body, clientId: session.clientId },
  };
  if (["connect", "chrome/cancel-registration"].includes(action)) {
    headers["X-LCT-Registration-Device-Id"] = body.deviceId ?? session.clientId;
    headers["X-LCT-Access-Code-Base64"] = btoa(
      Array.from(new TextEncoder().encode(code), (byte) =>
        String.fromCharCode(byte),
      ).join(""),
    );
  } else {
    Object.assign(headers, {
      Authorization: "Bearer " + (session.sessionToken ?? session.ticket),
      "X-LCT-Seat-Id": session.seatId,
      "X-LCT-Client-Id": session.clientId,
      "X-LCT-Run-Id": session.runId,
    });
    packet.runId = session.runId;
    packet.body.seatId = session.seatId;
  }
  const response = await request(
    normalizeServer(session.serverUrl) + "/api/student/" + action,
    {
      method: "POST",
      headers,
      body: JSON.stringify(packet),
      signal: AbortSignal.timeout(10000),
      redirect: "error",
      credentials: "omit",
    },
  );
  let result;
  try {
    result = await response.json();
  } catch {
    if (!response.ok)
      throw Object.assign(Error("요청에 실패했습니다."), {
        status: response.status,
      });
    throw Error("서버 응답을 해석할 수 없습니다.");
  }
  if (!response.ok)
    throw Object.assign(Error(result?.error ?? "요청에 실패했습니다."), {
      status: response.status,
      code: result?.code,
    });
  return result;
}

// 브라우저 세션을 유지하고 동일 RPC 연결을 재사용한다.
const HEARTBEAT_WATCHDOG_MS = 45_000;
const CONNECTION_TIMEOUT_MS = 10_000;
const HEALTH_CHECK_TIMEOUT_MS = 5_000;
const RPC_TIMEOUT_MS = 10_000;
export const SERVER_SHUTDOWN_CLOSE_CODE = 4001;
export const SERVER_SHUTDOWN_CLOSE_REASON = "SERVER_SHUTDOWN";
let socket;
let socketKey;
let opening;
let cancelOpening;
let watchdogTimer;
let reconnectTimer;
let desiredSession;
let desiredKey;
let lastOpenedKey;
let realtimeHandlers = {};
const pending = new Map();
let retryKey;
let failures = 0;
let retryAt = 0;
let serverShutdown = false;

function isServerShutdownClose(event) {
  return (
    event?.code === SERVER_SHUTDOWN_CLOSE_CODE ||
    event?.reason === SERVER_SHUTDOWN_CLOSE_REASON ||
    event?.code === 1001 ||
    /server shutting down/i.test(String(event?.reason ?? ""))
  );
}

export async function checkServerHealth(serverUrl, request = fetch) {
  try {
    const url = new URL("/api/health", normalizeServer(serverUrl));
    const response = await request(url, {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(HEALTH_CHECK_TIMEOUT_MS),
    });
    return response?.ok === true;
  } catch {
    return false;
  }
}

export function isServerShutdown() {
  return serverShutdown;
}

export function setRealtimeHandlers(handlers = {}) {
  realtimeHandlers = handlers ?? {};
}
export function isRealtimeConnected(session) {
  return Boolean(
    session &&
    socketKey === realtimeKey(session) &&
    socket?.readyState === WebSocket.OPEN,
  );
}
function resetRetry(key) {
  retryKey = key;
  failures = 0;
  retryAt = 0;
}
function recordFailure(key) {
  if (retryKey !== key) resetRetry(key);
  failures++;
  const baseDelay = Math.min(60_000, 5_000 * 2 ** Math.min(failures - 1, 4));
  retryAt = Date.now() + Math.round(baseDelay * (0.75 + Math.random() * 0.25));
}
function clearWatchdog() {
  if (watchdogTimer !== undefined) {
    clearTimeout(watchdogTimer);
    watchdogTimer = undefined;
  }
}
function clearReconnect() {
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
}
function scheduleReconnect() {
  if (reconnectTimer !== undefined || !desiredSession || !desiredKey) return;
  const targetKey = desiredKey;
  const delay = Math.max(1_000, retryAt - Date.now());
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    if (desiredKey !== targetKey || !desiredSession) return;
    void connectRealtime(desiredSession, targetKey).catch(() => {});
  }, delay);
  reconnectTimer.unref?.();
}
function armWatchdog(connection, key, session) {
  clearWatchdog();
  // Cloudflare 터널 유휴 종료 전에 서버 하트비트 누락을 감지해 재연결한다.
  watchdogTimer = setTimeout(() => {
    watchdogTimer = undefined;
    if (socket !== connection) return;
    failRealtime(connection, key, session, Error("실시간 생존 신호 시간 초과"));
  }, HEARTBEAT_WATCHDOG_MS);
  watchdogTimer.unref?.();
}

function failRealtime(
  connection,
  key,
  session,
  error,
  { serverShutdown: shutdown = false } = {},
) {
  if (socket !== connection || socketKey !== key) return;
  if (shutdown) serverShutdown = true;
  recordFailure(key);
  disposeRealtime(error);
  if (shutdown) {
    // 의도된 서버 종료(4001) 시 즉시 재연결을 시도하지 않고 오프라인/대기 상태로 전환한다.
    clearReconnect();
  } else {
    scheduleReconnect();
  }
  realtimeHandlers.onClose?.({ session, serverShutdown: shutdown });
}
export function closeRealtime() {
  desiredSession = undefined;
  desiredKey = undefined;
  lastOpenedKey = undefined;
  serverShutdown = false;
  clearReconnect();
  resetRetry(undefined);
  disposeRealtime();
}
function disposeRealtime(error = Error("실시간 연결이 종료되었습니다.")) {
  clearWatchdog();
  // 연결 중 취소·세션 변경 시에도 대기 중인 호출과 타이머를 즉시 정리한다.
  cancelOpening?.(error);
  cancelOpening = undefined;
  opening = undefined;
  const previousSocket = socket;
  socket = undefined;
  if (previousSocket) {
    previousSocket.onopen = null;
    previousSocket.onmessage = null;
    previousSocket.onerror = null;
    previousSocket.onclose = null;
    const openState = typeof WebSocket === "function" ? WebSocket.OPEN : 1;
    const connectingState =
      typeof WebSocket === "function" ? WebSocket.CONNECTING : 0;
    if (
      previousSocket.readyState === undefined ||
      previousSocket.readyState === openState ||
      previousSocket.readyState === connectingState
    ) {
      try {
        previousSocket.close();
      } catch {
        /* 이미 종료 중인 소켓은 무시한다. */
      }
    }
  }
  socketKey = undefined;
  for (const { reject, timer } of pending.values()) {
    clearTimeout(timer);
    reject(Error("실시간 연결이 종료되었습니다."));
  }
  pending.clear();
}
function realtimeKey(session) {
  return JSON.stringify([
    session.serverUrl,
    session.seatId,
    session.clientId,
    session.runId,
    session.sessionToken,
  ]);
}
function rememberSession(session, key) {
  if (desiredKey !== key) {
    clearReconnect();
    disposeRealtime();
    resetRetry(key);
    serverShutdown = false;
    lastOpenedKey = undefined;
  }
  desiredSession = session;
  desiredKey = key;
}

export function ensureRealtime(session, options = {}) {
  if (!session?.sessionToken) return;
  const key = realtimeKey(session);
  rememberSession(session, key);
  void connectRealtime(session, key, options).catch(() => {});
}

async function connectRealtime(session, key, { bypassCooldown = false } = {}) {
  if (desiredKey !== key) throw Error("실시간 연결이 변경되었습니다.");
  if (socketKey === key && opening) return opening;
  if (socketKey === key && socket?.readyState === WebSocket.OPEN) return socket;
  // 최초 연결, 자동 재연결, 사용자 RPC가 모두 동일한 재시도 제한을 사용한다.
  if (!bypassCooldown && retryKey === key && Date.now() < retryAt) {
    if (!serverShutdown) scheduleReconnect();
    const error = Error("실시간 연결을 다시 시도하는 중입니다.");
    if (serverShutdown) {
      error.code = "SERVER_SHUTDOWN";
      error.serverShutdown = true;
    }
    throw error;
  }
  clearReconnect();
  disposeRealtime();
  socketKey = key;

  let cancelled = false;
  let connection;
  let timer;
  let resolveOpening;
  let rejectOpening;
  const currentOpening = new Promise((resolve, reject) => {
    resolveOpening = resolve;
    rejectOpening = reject;
  });
  opening = currentOpening;
  cancelOpening = (error) => {
    cancelled = true;
    clearTimeout(timer);
    timer = undefined;
    rejectOpening(error);
  };

  // WebSocket 핸드셰이크(502) 오류를 방지하기 위해 서버 헬스체크를 먼저 수행한다.
  const healthy = await checkServerHealth(session.serverUrl);
  if (cancelled || desiredKey !== key || socketKey !== key) {
    return currentOpening;
  }
  if (!healthy) {
    const shutdown = serverShutdown;
    const error = Error(
      shutdown
        ? "서버가 종료되어 대기 중입니다."
        : "서버 상태를 확인할 수 없습니다.",
    );
    if (shutdown) {
      error.code = "SERVER_SHUTDOWN";
      error.serverShutdown = true;
    } else {
      recordFailure(key);
    }
    disposeRealtime(error);
    if (!shutdown) {
      scheduleReconnect();
      realtimeHandlers.onClose?.({ session, serverShutdown: false });
    }
    return currentOpening;
  }

  serverShutdown = false;
  try {
    const url = new URL(
      "/api/student/companion-socket",
      normalizeServer(session.serverUrl),
    );
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    connection = new WebSocket(url, [
      "lct-session",
      session.seatId,
      session.clientId,
      session.runId,
      session.sessionToken,
    ]);
    socket = connection;
  } catch (error) {
    failRealtime(connection, key, session, error);
    return currentOpening;
  }

  timer = setTimeout(() => {
    failRealtime(connection, key, session, Error("실시간 연결 시간 초과"));
  }, CONNECTION_TIMEOUT_MS);
  timer.unref?.();

  connection.onopen = () => {
    if (socket !== connection) return;
    clearTimeout(timer);
    timer = undefined;
    cancelOpening = undefined;
    opening = undefined;
    serverShutdown = false;
    resetRetry(key);
    const reconnected = lastOpenedKey === key;
    lastOpenedKey = key;
    armWatchdog(connection, key, session);
    resolveOpening(connection);
    realtimeHandlers.onOpen?.({ session, reconnected });
  };
  // 의도된 서버 종료(4001)와 실제 연결 오류를 구분하여 즉시 재연결 및 502 오류를 방지한다.
  connection.onclose = (event) => {
    const shutdown = isServerShutdownClose(event);
    failRealtime(
      connection,
      key,
      session,
      Error(shutdown ? "서버가 종료되었습니다." : "실시간 연결 실패"),
      { serverShutdown: shutdown },
    );
  };
  // 브라우저는 Upgrade 실패의 HTTP 상태(예: 502)를 제공하지 않는다.
  connection.onerror = () => {
    failRealtime(connection, key, session, Error("실시간 연결 실패"));
  };
  connection.onmessage = ({ data }) => {
    if (socket !== connection) return;
    armWatchdog(connection, key, session);
    try {
      const message = JSON.parse(data);
      if (message.event === "realtime:heartbeat") {
        resetRetry(key);
        return;
      }
      if (message.event !== "rpc:result") {
        if (typeof message.event === "string")
          realtimeHandlers.onEvent?.(message.event, message.payload, session);
        return;
      }
      const entry = pending.get(message.requestId);
      if (!entry) return;
      pending.delete(message.requestId);
      clearTimeout(entry.timer);
      if (message.status >= 200 && message.status < 300) {
        resetRetry(key);
        entry.resolve(message.data);
      } else
        entry.reject(
          Object.assign(
            Error(message.data?.error ?? "요청에 실패했습니다."),
            {
              status: message.status,
              code: message.data?.code,
            },
          ),
        );
    } catch {
      /* 잘못된 메시지는 무시 */
    }
  };
  return currentOpening;
}
// 일반 조회·등록·수정·삭제, 파일 전송 및 세션 라이프사이클은 HTTP를 일관되게 사용한다.
const HTTP_ONLY_ACTIONS = new Set([
  "connect",
  "chrome/cancel-registration",
  "chrome/editor-ticket",
  "chrome/editor-revoke",
  "chrome/disconnect",
  "disconnect",
  "chrome/screen-share/frame",
  "questions/list",
  "questions/send",
  "help-request",
  "help-cancel",
]);

export async function realtimePost(
  session,
  action,
  body = {},
  id = crypto.randomUUID(),
  code,
) {
  if (HTTP_ONLY_ACTIONS.has(action)) {
    if (["disconnect", "chrome/disconnect"].includes(action)) closeRealtime();
    return post(session, action, body, id, code);
  }
  const packet = {
    id,
    clientId: session.clientId,
    runId: session.runId,
    body: { ...body, clientId: session.clientId, seatId: session.seatId },
  };
  const readOnly = action === "chrome/state";
  const httpFallbackOnDisconnect = readOnly;
  const key = realtimeKey(session);
  rememberSession(session, key);
  // 연결을 아직 한 번도 열지 못한 경우에도 상태 조회와 재연결은 독립적으로 진행한다.
  let connection;
  try {
    connection = await connectRealtime(session, key);
  } catch (error) {
    if (httpFallbackOnDisconnect && desiredKey === key && !serverShutdown)
      return post(session, action, body, id);
    throw error;
  }
  return new Promise((resolve, reject) => {
    if (connection !== socket || connection.readyState !== WebSocket.OPEN) {
      reject(Error("실시간 연결이 종료되었습니다."));
      return;
    }
    const requestId = crypto.randomUUID();
    const timer = setTimeout(() => {
      pending.delete(requestId);
      failRealtime(connection, key, session, Error("실시간 응답 시간 초과"));
      reject(Error("실시간 응답 시간 초과"));
    }, RPC_TIMEOUT_MS);
    pending.set(requestId, { resolve, reject, timer });
    try {
      connection.send(
        JSON.stringify({ event: "rpc", requestId, action, packet }),
      );
    } catch (error) {
      pending.delete(requestId);
      clearTimeout(timer);
      failRealtime(connection, key, session, error);
      reject(error);
    }
  }).catch((error) => {
    // 조회 RPC의 일시적 서버 오류는 연결을 정리하고 HTTP로 복구한다.
    if (readOnly && [500, 502, 503, 504].includes(error.status)) {
      failRealtime(connection, key, session, error);
      if (desiredKey === key) return post(session, action, body, id);
    }
    // 상태 조회는 전송 후 응답을 잃어도 HTTP로 안전하게 다시 조회할 수 있다.
    // 단, 정상 서버 종료로 연결이 닫힌 경우에는 즉시 HTTP 재시도로 오류를 누적하지 않는다.
    if (
      desiredKey === key &&
      (error.code === "REALTIME_HTTP_REQUIRED" ||
        (readOnly && error.status === undefined && !serverShutdown))
    )
      return post(session, action, body, id);
    throw error;
  });
}
