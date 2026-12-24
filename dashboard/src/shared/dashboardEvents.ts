import {
  retryInterval,
  startDashboardSnapshotSync,
  startScreenSnapshotSync,
  type DashboardEvent,
} from "./remoteDashboardTransport.ts";

const clientId = crypto.randomUUID();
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
  "screen:ended",
]);
type Listener = (payload: never) => void;
const listeners = new Map<string, Set<Listener>>();
let currentRunId: string | undefined;
let activeTransport: "socket" | undefined;
let realtimeSocket: WebSocket | null = null;
let snapshotSync: ReturnType<typeof startDashboardSnapshotSync> | null = null;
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
  transport: "socket",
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

function syncLargeState(onFailure: () => void) {
  if (!realtimeEnabled) return;
  snapshotSync ??= startDashboardSnapshotSync({
    onEvents(result) {
      if (result.reset || !currentRunId)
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
  get connected() {
    return activeTransport !== undefined && currentRunId !== undefined;
  },
  on(event: string, listener: Listener) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(listener);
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
    connectRealtime();
  },
  disconnect() {
    realtimeEnabled = false;
    clearTimeout(reconnectTimer);
    clearTimeout(socketWatchdog);
    const socket = realtimeSocket;
    realtimeSocket = null;
    socket?.close();
    snapshotSync?.stop();
    snapshotSync = null;
    stopScreen();
    desiredScreenSeat = null;
    currentRunId = undefined;
    activeTransport = undefined;
    reconnectFailures = 0;
    disconnectedNotified = false;
  },
};

function scheduleReconnect() {
  if (!realtimeEnabled) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(
    connectRealtime,
    retryInterval(2500, ++reconnectFailures),
  );
}

// 재연결 후 초기 상태를 모두 수신한 시점에 연결을 확정한다.
function connectRealtime() {
  if (!realtimeEnabled || realtimeSocket) return;
  const url = new URL("/api/dashboard/socket", window.location.href);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("studentDelta", "1");
  url.searchParams.set("snapshotFallback", "1");
  let socket: WebSocket;
  try {
    socket = new WebSocket(url);
  } catch {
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
    realtimeSocket = null;
    socket.close();
    snapshotSync?.stop();
    snapshotSync = null;
    markDisconnected();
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
    if (incoming.event === "realtime:snapshot-required") {
      // 대용량 상태는 HTTP로 복구하고 정상 소켓을 불필요하게 재연결하지 않는다.
      snapshotOnly = true;
      ready = true;
      rpcSupported =
        (incoming as DashboardEvent & { rpc?: boolean }).rpc === true;
      const actions = (incoming as DashboardEvent & { actions?: string[] })
        .actions;
      supportedRpcActions = Array.isArray(actions) ? new Set(actions) : null;
      initialEvents.length = 0;
      reconnectFailures = 0;
      resetWatchdog(40000);
      activeTransport = "socket";
      syncLargeState(fail);
      return;
    }
    if (incoming.event === "realtime:heartbeat") {
      if (ready) resetWatchdog(40000);
      return;
    }
    if (incoming.event === "screen:frame-available") {
      if (
        (incoming.payload as { seatId?: string })?.seatId ===
        subscribedScreenSeat
      )
        screenSync?.refresh();
      return;
    }
    if (incoming.event === "realtime:invalidate" && snapshotOnly) {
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
        rpcSupported =
          (incoming as DashboardEvent & { rpc?: boolean }).rpc === true;
        const actions = (incoming as DashboardEvent & { actions?: unknown })
          .actions;
        supportedRpcActions = Array.isArray(actions)
          ? new Set(
              actions.filter(
                (action): action is string => typeof action === "string",
              ),
            )
          : null;
        reconnectFailures = 0;
        resetWatchdog(40000);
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
export async function dashboardMutation<T = Record<string, unknown>>(
  action: DashboardAction,
  body: object,
  { signal }: { signal?: AbortSignal } = {},
): Promise<MutationResult<T>> {
  if (!currentRunId) throw Error("서버 실행 정보를 기다리는 중입니다.");
  const requestRunId = currentRunId;
  const payload = JSON.stringify({
    id: crypto.randomUUID(),
    clientId,
    runId: requestRunId,
    body,
  });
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
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
            : AbortSignal.timeout(10000),
          redirect: "error",
        });
      const useRealtime =
        activeTransport === "socket" &&
        rpcSupported &&
        action !== "attachment" &&
        (!supportedRpcActions || supportedRpcActions.has(action)) &&
        socket?.readyState === WebSocket.OPEN &&
        new TextEncoder().encode(payload).length <= 2 * 1024 * 1024;
      let response = useRealtime
        ? await requestRealtime(socket, action, payload, signal)
        : await httpRequest();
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
  payload: string,
  signal?: AbortSignal,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const fail = () => {
      finish(Error("Realtime response unavailable"));
      if (socket.readyState === WebSocket.OPEN) socket.close();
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
      finish(
        undefined,
        new Response(JSON.stringify(message.data), {
          status: message.status,
          headers,
        }),
      );
    };
    const timer = setTimeout(fail, 10000);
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
          packet: JSON.parse(payload),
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
  const seconds = Number(retryAfter);
  const requested =
    retryAfter == null
      ? 0
      : Number.isFinite(seconds)
        ? seconds * 1000
        : Math.max(0, Date.parse(retryAfter) - Date.now()) || 0;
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
function syncScreenSubscription() {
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
