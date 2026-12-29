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
let socket;
let socketKey;
let opening;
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
  clearReconnect();
  if (!desiredSession || !desiredKey) return;
  const targetSession = desiredSession;
  const targetKey = desiredKey;
  const delay = Math.max(1_000, retryAt - Date.now());
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    if (desiredKey !== targetKey || !desiredSession) return;
    void connectRealtime(targetSession, targetKey).catch(() => {});
  }, delay);
  reconnectTimer.unref?.();
}
function armWatchdog(connection, key, session) {
  clearWatchdog();
  // Cloudflare 터널 유휴 종료 전에 서버 하트비트 누락을 감지해 재연결한다.
  watchdogTimer = setTimeout(() => {
    watchdogTimer = undefined;
    if (socket !== connection) return;
    recordFailure(key);
    disposeRealtime();
    realtimeHandlers.onClose?.({ session });
    scheduleReconnect();
  }, HEARTBEAT_WATCHDOG_MS);
  watchdogTimer.unref?.();
}
export function closeRealtime() {
  desiredSession = undefined;
  desiredKey = undefined;
  lastOpenedKey = undefined;
  clearReconnect();
  resetRetry(undefined);
  disposeRealtime();
}
function disposeRealtime() {
  clearWatchdog();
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
  opening = undefined;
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
export function ensureRealtime(session) {
  if (!session?.sessionToken) return;
  const key = realtimeKey(session);
  desiredSession = session;
  desiredKey = key;
  if (socketKey === key && (socket?.readyState === WebSocket.OPEN || opening))
    return;
  if (retryKey === key && Date.now() < retryAt) {
    scheduleReconnect();
    return;
  }
  void connectRealtime(session, key).catch(() => {});
}
async function connectRealtime(session, key) {
  if (socketKey === key && socket?.readyState === WebSocket.OPEN) return socket;
  if (socketKey === key && opening) return opening;
  clearReconnect();
  disposeRealtime();
  socketKey = key;
  const url = new URL(
    "/api/student/companion-socket",
    normalizeServer(session.serverUrl),
  );
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const connection = new WebSocket(url, [
    "lct-session",
    session.seatId,
    session.clientId,
    session.runId,
    session.sessionToken,
  ]);
  socket = connection;
  opening = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (socket === connection) {
        recordFailure(key);
        disposeRealtime();
        realtimeHandlers.onClose?.({ session });
        scheduleReconnect();
      }
      reject(Error("실시간 연결 시간 초과"));
    }, 5000);
    connection.onopen = () => {
      clearTimeout(timer);
      if (socket !== connection) {
        connection.close();
        reject(Error("실시간 연결이 변경되었습니다."));
        return;
      }
      opening = undefined;
      const reconnected = lastOpenedKey === key;
      lastOpenedKey = key;
      armWatchdog(connection, key, session);
      resolve(connection);
      realtimeHandlers.onOpen?.({ session, reconnected });
    };
    connection.onclose = connection.onerror = () => {
      clearTimeout(timer);
      reject(Error("실시간 연결 실패"));
      if (socket === connection) {
        recordFailure(key);
        disposeRealtime();
        realtimeHandlers.onClose?.({ session });
        scheduleReconnect();
      }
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
  });
  return opening;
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
  if (retryKey !== key) resetRetry(key);
  // WebSocket 장애 쿨다운 중에는 실시간 상태 동기화 조회만 HTTP로 대체한다.
  if (httpFallbackOnDisconnect && Date.now() < retryAt)
    return post(session, action, body, id);
  let connection;
  try {
    connection = await connectRealtime(session, key);
  } catch (error) {
    if (retryKey === key && Date.now() >= retryAt) recordFailure(key);
    if (httpFallbackOnDisconnect) return post(session, action, body, id);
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
      if (socket === connection) {
        recordFailure(key);
        disposeRealtime();
        scheduleReconnect();
      }
      reject(Error("실시간 응답 시간 초과"));
    }, 10000);
    pending.set(requestId, { resolve, reject, timer });
    try {
      connection.send(
        JSON.stringify({ event: "rpc", requestId, action, packet }),
      );
    } catch (error) {
      pending.delete(requestId);
      clearTimeout(timer);
      if (socket === connection) {
        recordFailure(key);
        disposeRealtime();
        scheduleReconnect();
      }
      reject(error);
    }
  }).catch((error) => {
    // 조회 RPC의 일시적 서버 오류는 연결을 정리하고 HTTP로 복구한다.
    if (readOnly && [500, 502, 503, 504].includes(error.status)) {
      if (socket === connection && retryKey === key) {
        recordFailure(key);
        disposeRealtime();
        scheduleReconnect();
      }
      return post(session, action, body, id);
    }
    // 상태 조회는 전송 후 응답을 잃어도 HTTP로 안전하게 다시 조회할 수 있다.
    if (
      error.code === "REALTIME_HTTP_REQUIRED" ||
      (readOnly && error.status === undefined)
    )
      return post(session, action, body, id);
    throw error;
  });
}
