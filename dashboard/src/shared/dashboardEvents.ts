import {
  DASHBOARD_READ_TIMEOUT_MS,
  dashboardReadSignal,
} from "./dashboardReadTimeout.ts";
import {
  parseRetryAfterMs,
  retryInterval,
  startDashboardSnapshotSync,
  startScreenSnapshotSync,
  type DashboardEvent,
} from "./remoteDashboardTransport.ts";

export function createRandomId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const clientId = createRandomId();
const INITIAL_EVENTS = [
  "server-run",
  "seat-layout",
  "students",
  "help-requests",
  "online-questions",
  "activity-logs-changed",
];
const eventNames = new Set([
  ...INITIAL_EVENTS,
  "students:delta",
  "online-question-changed",
  "question-tags",
  "work:changed",
  "diagnosis-history-changed",
  "screen:ended",
  "survey:changed",
  "reports:changed",
]);
type Listener = (payload: never) => void;
const listeners = new Map<string, Set<Listener>>();
const POLL_INTERVAL_MS = 3000;
let currentRunId: string | undefined;
let activeTransport: "socket" | "polling" | undefined;
let realtimeSocket: WebSocket | null = null;
let snapshotSync: ReturnType<typeof startDashboardSnapshotSync> | null = null;
let pollingSync: ReturnType<typeof startDashboardSnapshotSync> | null = null;
let pollingTimer: ReturnType<typeof setTimeout> | undefined;
let pollFailures = 0;
let socketWatchdog: ReturnType<typeof setTimeout> | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectFailures = 0;
let realtimeEnabled = false;
let rpcSupported = false;
let supportedRpcActions: Set<string> | null = null;
let disconnectedNotified = false;
let screenSync: ReturnType<typeof startScreenSnapshotSync> | null = null;
let desiredScreenSeat: string | null = null;
let subscribedScreenSeat: string | null = null;
let lastNotifiedScreenSeat: string | null | undefined = undefined;
let lastNotifiedScreenSocket: WebSocket | null = null;
let lifecycleBound = false;

function detachAndCloseSocket(socket: WebSocket | null, code?: number) {
  if (!socket) return;
  socket.onmessage = null;
  socket.onerror = null;
  socket.onclose = null;
  const openState = typeof WebSocket === "function" ? WebSocket.OPEN : 1;
  const connectingState =
    typeof WebSocket === "function" ? WebSocket.CONNECTING : 0;
  if (
    socket.readyState === undefined ||
    socket.readyState === openState ||
    socket.readyState === connectingState
  ) {
    try {
      if (code !== undefined && socket.readyState === openState)
        socket.close(code);
      else socket.close();
    } catch {
      /* 이미 종료 중인 소켓은 무시한다. */
    }
  }
}

function stopPollingFallback() {
  clearTimeout(pollingTimer);
  pollingTimer = undefined;
  pollFailures = 0;
  pollingSync?.stop();
  pollingSync = null;
}

function handlePageHide() {
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  clearTimeout(socketWatchdog);
  socketWatchdog = undefined;
  stopPollingFallback();
  snapshotSync?.stop();
  snapshotSync = null;
  const socket = realtimeSocket;
  realtimeSocket = null;
  detachAndCloseSocket(socket, 1000);
  markDisconnected();
}

function handlePageShow() {
  if (realtimeEnabled && !realtimeSocket) connectRealtime();
}

function bindLifecycle() {
  if (
    lifecycleBound ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  )
    return;
  lifecycleBound = true;
  window.addEventListener("pagehide", handlePageHide);
  window.addEventListener("pageshow", handlePageShow);
}

function unbindLifecycle() {
  if (
    !lifecycleBound ||
    typeof window === "undefined" ||
    typeof window.removeEventListener !== "function"
  )
    return;
  lifecycleBound = false;
  window.removeEventListener("pagehide", handlePageHide);
  window.removeEventListener("pageshow", handlePageShow);
}

function publish(event: string, payload?: unknown) {
  for (const listener of listeners.get(event) ?? []) listener(payload as never);
}

function stopScreen() {
  screenSync?.stop();
  screenSync = null;
  subscribedScreenSeat = null;
}

function replaceState(
  runId: string,
  events: DashboardEvent[],
  transport: "socket" | "polling",
) {
  if (currentRunId !== runId) stopScreen();
  currentRunId = runId;
  disconnectedNotified = false;
  activeTransport = transport;
  for (const { event, payload } of events) publish(event, payload);
  publish("connect");
  syncScreenSubscription();
}

function markDisconnected() {
  currentRunId = undefined;
  activeTransport = undefined;
  stopScreen();
  if (!disconnectedNotified) {
    disconnectedNotified = true;
    publish("disconnect");
  }
}

function startPollingFallback() {
  if (!realtimeEnabled || pollingSync) return;
  const scheduleNextPoll = (delayMs: number) => {
    if (!realtimeEnabled || !pollingSync) return;
    clearTimeout(pollingTimer);
    pollingTimer = setTimeout(() => {
      pollingTimer = undefined;
      pollingSync?.refresh();
    }, delayMs);
  };
  pollingSync = startDashboardSnapshotSync({
    onEvents(result) {
      if (!realtimeEnabled || !pollingSync) return;
      pollFailures = 0;
      if (result.reset || !currentRunId || activeTransport !== "polling")
        replaceState(result.runId, result.events, "polling");
      else
        for (const { event, payload } of result.events) publish(event, payload);
      scheduleNextPoll(POLL_INTERVAL_MS);
    },
    onDisconnect() {
      if (!realtimeEnabled || !pollingSync) return;
      markDisconnected();
      scheduleNextPoll(retryInterval(POLL_INTERVAL_MS, pollFailures++));
    },
  });
  pollingSync.refresh();
}

function syncLargeState(onFailure: () => void) {
  if (!realtimeEnabled) return;
  snapshotSync ??= startDashboardSnapshotSync({
    onEvents(result) {
      if (result.reset || !currentRunId || activeTransport !== "socket")
        replaceState(result.runId, result.events, "socket");
      else
        for (const { event, payload } of result.events) publish(event, payload);
    },
    onDisconnect: onFailure,
  });
  snapshotSync.refresh();
}

export const dashboardEvents = {
  get socketConnected() {
    return activeTransport === "socket";
  },
  get transportMode() {
    return activeTransport ?? "disconnected";
  },
  get connected() {
    return activeTransport !== undefined && currentRunId !== undefined;
  },
  on(event: string, listener: Listener) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(listener);
    return () => {
      this.off(event, listener);
    };
  },
  off(event: string, listener?: Listener) {
    if (listener) {
      const eventListeners = listeners.get(event);
      eventListeners?.delete(listener);
      if (eventListeners?.size === 0) listeners.delete(event);
    } else listeners.delete(event);
  },
  connect() {
    if (realtimeEnabled) return;
    realtimeEnabled = true;
    bindLifecycle();
    connectRealtime();
  },
  disconnect() {
    realtimeEnabled = false;
    unbindLifecycle();
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    clearTimeout(socketWatchdog);
    socketWatchdog = undefined;
    const socket = realtimeSocket;
    realtimeSocket = null;
    detachAndCloseSocket(socket, 1000);
    stopPollingFallback();
    snapshotSync?.stop();
    snapshotSync = null;
    stopScreen();
    desiredScreenSeat = null;
    currentRunId = undefined;
    activeTransport = undefined;
    rpcSupported = false;
    supportedRpcActions = null;
    reconnectFailures = 0;
    disconnectedNotified = false;
  },
};

function scheduleReconnect() {
  if (!realtimeEnabled) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(
    connectRealtime,
    retryInterval(2500, reconnectFailures++),
  );
}

// 재연결 후 초기 상태를 모두 수신한 시점에 연결을 확정한다.
function connectRealtime() {
  if (!realtimeEnabled || realtimeSocket) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  const url = new URL("/api/dashboard/socket", window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("studentDelta", "1");
  url.searchParams.set("snapshotFallback", "1");
  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch {
    startPollingFallback();
    scheduleReconnect();
    return;
  }
  realtimeSocket = socket;
  let ready = false;
  let snapshotOnly = false;
  let initialRunId: string | undefined;
  const initialEvents: DashboardEvent[] = [];
  const fail = () => {
    if (realtimeSocket !== socket) return;
    clearTimeout(socketWatchdog);
    socketWatchdog = undefined;
    realtimeSocket = null;
    detachAndCloseSocket(socket);
    snapshotSync?.stop();
    snapshotSync = null;
    if (activeTransport === "socket") {
      // 화면 공유 등 WebSocket 전용 구독자에게 소켓 해제를 알리고 HTTP Polling 대체 통신으로 전환한다.
      markDisconnected();
    }
    startPollingFallback();
    scheduleReconnect();
  };
  const resetWatchdog = (delay: number) => {
    clearTimeout(socketWatchdog);
    socketWatchdog = setTimeout(fail, delay);
  };
  resetWatchdog(5000);
  socket.onmessage = (message) => {
    if (realtimeSocket !== socket) return;
    let incoming: DashboardEvent;
    try {
      incoming = JSON.parse(message.data);
    } catch {
      return;
    }
    const applyRpcCapabilities = (
      event: DashboardEvent & { rpc?: boolean; actions?: unknown },
    ) => {
      rpcSupported = event.rpc === true;
      supportedRpcActions = Array.isArray(event.actions)
        ? new Set(
            event.actions.filter(
              (action): action is string => typeof action === "string",
            ),
          )
        : null;
    };
    if (incoming.event === "realtime:snapshot-required") {
      // 대용량 상태는 HTTP로 복구하고 정상 소켓을 불필요하게 재연결하지 않는다.
      snapshotOnly = true;
      ready = true;
      applyRpcCapabilities(incoming);
      initialEvents.length = 0;
      reconnectFailures = 0;
      resetWatchdog(40000);
      stopPollingFallback();
      if (currentRunId) activeTransport = "socket";
      syncLargeState(fail);
      return;
    }
    if (incoming.event === "realtime:heartbeat") {
      if (ready) resetWatchdog(40000);
      return;
    }
    if (incoming.event === "screen:frame-available") {
      if (ready) resetWatchdog(40000);
      if (
        (incoming.payload as { seatId?: string })?.seatId ===
        subscribedScreenSeat
      )
        screenSync?.refresh();
      return;
    }
    if (incoming.event === "realtime:invalidate" && snapshotOnly) {
      resetWatchdog(40000);
      syncLargeState(fail);
      return;
    }
    if (snapshotOnly) return;
    if (!ready) {
      if (incoming.event === "realtime:ready") {
        const allReceived = INITIAL_EVENTS.every((name) =>
          initialEvents.some(({ event }) => event === name),
        );
        if (!initialRunId || !allReceived) return fail();
        ready = true;
        applyRpcCapabilities(incoming);
        reconnectFailures = 0;
        resetWatchdog(40000);
        stopPollingFallback();
        snapshotSync?.stop();
        snapshotSync = null;
        replaceState(initialRunId, initialEvents, "socket");
        initialEvents.length = 0;
        return;
      }
      if (!eventNames.has(incoming.event)) return;
      if (incoming.event === "server-run") {
        initialRunId = (incoming.payload as { id?: string } | null)?.id;
      }
      initialEvents.push(incoming);
      return;
    }
    if (eventNames.has(incoming.event)) {
      resetWatchdog(40000);
      publish(incoming.event, incoming.payload);
    }
  };
  socket.onerror = fail;
  socket.onclose = fail;
}

type DashboardAction =
  | "seat-layout"
  | "student-disconnect"
  | "help-requests/start"
  | "help-requests/requeue"
  | "help-requests/complete"
  | "help-requests/record"
  | "help-requests/label"
  | "attachment"
  | "questions/answer"
  | "questions/tags"
  | "questions/present"
  | "screen-share/request"
  | "screen-share/signal"
  | "ping";
type MutationResult<T> = { status: number; data: T & { error?: string } };

// 요청 ID를 재사용하여 응답 유실 시 중복 업무 처리를 방지한다.
const textEncoder = new TextEncoder();
// 일반 조회·등록·수정·삭제 및 파일 조회는 HTTP를 사용하고, 실시간 제어·화면 공유 시그널링만 WebSocket RPC를 우선 사용한다.
const REALTIME_MUTATION_ACTIONS = new Set<DashboardAction>([
  "ping",
  "screen-share/request",
  "screen-share/signal",
]);

export async function dashboardMutation<T = Record<string, unknown>>(
  action: DashboardAction,
  body: object,
  { signal }: { signal?: AbortSignal } = {},
): Promise<MutationResult<T>> {
  if (!currentRunId) throw Error("서버 실행 정보를 기다리는 중입니다.");
  const requestRunId = currentRunId;
  const envelope = {
    id: createRandomId(),
    clientId,
    runId: requestRunId,
    body,
  };
  const payload = JSON.stringify(envelope);
  const payloadBytes = textEncoder.encode(payload).length;
  // 시그널링은 화면 공유 자체의 조회 루프에서 재시도한다.
  const maxAttempts = action === "screen-share/signal" ? 1 : 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal?.throwIfAborted();
    // 새 서버 실행이 확인되면 이전 실행의 변경 요청을 재전송하지 않는다.
    if (currentRunId && currentRunId !== requestRunId)
      throw Error("서버 실행이 변경되었습니다. 다시 요청하세요.");
    try {
      const socket = realtimeSocket;
      const httpRequest = () =>
        fetch(`/api/dashboard/${action}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
          signal: dashboardReadSignal(signal, DASHBOARD_READ_TIMEOUT_MS),
          redirect: "error",
        });
      const socketOpenState =
        typeof WebSocket === "function" ? WebSocket.OPEN : 1;
      const useRealtime =
        activeTransport === "socket" &&
        rpcSupported &&
        REALTIME_MUTATION_ACTIONS.has(action) &&
        (!supportedRpcActions || supportedRpcActions.has(action)) &&
        socket?.readyState === socketOpenState &&
        payloadBytes <= 2 * 1024 * 1024;
      let response: Response;
      if (useRealtime) {
        try {
          response = await requestRealtime(socket, action, envelope, signal);
        } catch (error) {
          if (
            signal?.aborted ||
            action === "screen-share/signal" ||
            (currentRunId && currentRunId !== requestRunId)
          )
            throw error;
          // 실시간 요청 중 소켓이 끊어지면 동일 멱등성 ID로 즉시 HTTP 대체 전송한다.
          response = await httpRequest();
        }
      } else {
        response = await httpRequest();
      }
      if (useRealtime && response.status === 413) {
        const data = await response
          .clone()
          .json()
          .catch(() => null);
        if (data?.code === "REALTIME_HTTP_REQUIRED") {
          await response.body?.cancel();
          signal?.throwIfAborted();
          if (currentRunId && currentRunId !== requestRunId)
            throw Error("서버 실행이 변경되었습니다. 다시 요청하세요.");
          response = await httpRequest();
        }
      }
      if (
        attempt < maxAttempts - 1 &&
        [408, 425, 429, 500, 502, 503, 504].includes(response.status)
      ) {
        const retryAfter = response.headers.get("Retry-After");
        await response.body?.cancel();
        await waitRetry(attempt, retryAfter, signal);
        continue;
      }
      let data;
      try {
        data = await response.json();
      } catch (error) {
        if (response.ok) throw error;
        data = { error: `HTTP ${response.status}` };
      }
      signal?.throwIfAborted();
      if (currentRunId && currentRunId !== requestRunId)
        throw Error("서버 실행이 변경되었습니다. 다시 요청하세요.");
      return { status: response.status, data };
    } catch (error) {
      if (
        signal?.aborted ||
        attempt === maxAttempts - 1 ||
        (currentRunId && currentRunId !== requestRunId)
      )
        throw error;
      await waitRetry(attempt, null, signal);
    }
  }
  throw Error("서버 응답을 확인하지 못했습니다.");
}

// 요청별 응답을 연결하고 종료·취소 시 리스너를 정리한다.
function requestRealtime(
  socket: WebSocket,
  action: DashboardAction,
  packet: object,
  signal?: AbortSignal,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const requestId = createRandomId();
    const fail = () => {
      finish(Error("Realtime response unavailable"));
    };
    const abort = () => finish(signal?.reason ?? Error("Aborted"));
    const receive = (event: MessageEvent) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (message.event !== "rpc:result" || message.requestId !== requestId)
        return;
      const headers = new Headers();
      if (message.retryAfter != null)
        headers.set("Retry-After", String(message.retryAfter));
      const nullBody =
        message.status === 204 ||
        message.status === 205 ||
        message.status === 304;
      finish(
        undefined,
        new Response(nullBody ? null : JSON.stringify(message.data), {
          status: message.status,
          headers,
        }),
      );
    };
    const timer = setTimeout(fail, DASHBOARD_READ_TIMEOUT_MS);
    function finish(error?: unknown, response?: Response) {
      clearTimeout(timer);
      socket.removeEventListener("message", receive);
      socket.removeEventListener("close", fail);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else if (response) resolve(response);
    }
    socket.addEventListener("message", receive);
    socket.addEventListener("close", fail, { once: true });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) return abort();
    try {
      socket.send(
        JSON.stringify({
          event: "rpc",
          requestId,
          action,
          packet,
        }),
      );
    } catch {
      fail();
    }
  });
}

function waitRetry(
  attempt: number,
  retryAfter?: string | null,
  signal?: AbortSignal,
) {
  const base = 1000 * 2 ** attempt;
  const requested = parseRetryAfterMs(retryAfter ?? null);
  const delay = Math.max(
    base / 2 + (Math.random() * base) / 2,
    Math.min(requested, 300000),
  );
  signal?.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, delay);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

// 프레임의 변경 알림을 수신한 경우에만 HTTP로 데이터를 조회한다.
function notifyScreenSubscription() {
  const openState = typeof WebSocket === "function" ? WebSocket.OPEN : 1;
  if (realtimeSocket?.readyState !== openState) return;
  if (lastNotifiedScreenSocket !== realtimeSocket) {
    lastNotifiedScreenSocket = realtimeSocket;
    lastNotifiedScreenSeat = undefined;
  }
  if (desiredScreenSeat === lastNotifiedScreenSeat) return;
  try {
    realtimeSocket.send(
      JSON.stringify({
        event: "screen:subscribe",
        seatId: desiredScreenSeat,
      }),
    );
    lastNotifiedScreenSeat = desiredScreenSeat;
  } catch {
    /* 소켓 전송 오류는 재연결 루프에서 복구한다. */
  }
}

function syncScreenSubscription() {
  notifyScreenSubscription();
  if (desiredScreenSeat === subscribedScreenSeat && screenSync) return;
  stopScreen();
  if (!desiredScreenSeat || !currentRunId) return;
  subscribedScreenSeat = desiredScreenSeat;
  screenSync = startScreenSnapshotSync(
    desiredScreenSeat,
    (frame) => publish("screen:frame", frame),
    () => publish("screen:disconnect"),
  );
}

export function subscribeScreen(seatId: string | null) {
  desiredScreenSeat = seatId;
  syncScreenSubscription();
}
