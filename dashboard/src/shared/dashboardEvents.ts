import {
  startDashboardPolling,
  startScreenPolling,
} from "./remoteDashboardTransport";

// 로컬 개발은 기존 SSE, 전용 HTTPS 대시보드는 Quick Tunnel 호환 폴링을 사용한다.
const remoteDashboard = !["localhost", "127.0.0.1", "[::1]"].includes(
  window.location.hostname,
);
let stopRemotePolling: (() => void) | null = null;
let stopRemoteScreenPolling: (() => void) | null = null;
let remoteScreenSeat: string | null = null;
const clientId = crypto.randomUUID();
let currentRunId: string | undefined;
let source: EventSource | null = null;
let screenSource: EventSource | null = null;
let desiredScreenSeat: string | null = null;
type Listener = (payload: never) => void;
const listeners = new Map<string, Set<Listener>>();
const eventNames = [
  "server-run",
  "seat-layout",
  "students",
  "help-requests",
  "online-questions",
  "online-question-changed",
  "activity-logs-changed",
  "work:changed",
  "screen:ended",
];
function publish(event: string, payload?: unknown) {
  for (const listener of listeners.get(event) ?? []) listener(payload as never);
}

export const dashboardEvents = {
  get connected() {
    return remoteDashboard
      ? currentRunId !== undefined
      : source?.readyState === EventSource.OPEN;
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
    if (remoteDashboard) {
      if (stopRemotePolling) return;
      stopRemotePolling = startDashboardPolling({
        onEvents(result) {
          if (result.reset) currentRunId = result.runId;
          for (const { event, payload } of result.events) {
            publish(event, payload);
            if (event === "server-run") {
              publish("connect");
              if (desiredScreenSeat) subscribeScreen(desiredScreenSeat);
            }
          }
        },
        onDisconnect() {
          currentRunId = undefined;
          stopRemoteScreenPolling?.();
          stopRemoteScreenPolling = null;
          remoteScreenSeat = null;
          publish("disconnect");
        },
      });
      return;
    }
    if (source) return;
    const connection = new EventSource(
      `/api/dashboard/events?clientId=${encodeURIComponent(clientId)}&channel=state`,
    );
    source = connection;
    connection.onopen = () => {
      if (source === connection) currentRunId = undefined;
    };
    connection.onerror = () => {
      if (source === connection) {
        currentRunId = undefined;
        publish("disconnect");
      }
    };
    for (const name of eventNames)
      connection.addEventListener(name, (event: MessageEvent<string>) => {
        if (source !== connection) return;
        try {
          const payload = JSON.parse(event.data);
          if (name === "server-run") currentRunId = payload.id;
          publish(name, payload);
          if (name === "server-run") {
            publish("connect");
            if (desiredScreenSeat) syncScreenSubscription();
          }
        } catch (error) {
          console.error("Invalid dashboard event", name, error);
        }
      });
  },
  disconnect() {
    stopRemotePolling?.();
    stopRemotePolling = null;
    stopRemoteScreenPolling?.();
    stopRemoteScreenPolling = null;
    remoteScreenSeat = null;
    source?.close();
    source = null;
    screenSource?.close();
    screenSource = null;
    desiredScreenSeat = null;
    currentRunId = undefined;
  },
};

type DashboardAction =
  | "seat-layout"
  | "student-disconnect"
  | "help-requests/start"
  | "help-requests/requeue"
  | "help-requests/complete"
  | "help-requests/record"
  | "attachment"
  | "questions/answer"
  | "screen-share/request"
  | "screen-share/subscribe"
  | "screen-share/signal"
  | "ping";
type MutationResult<T> = { status: number; data: T & { error?: string } };

// 요청 ID를 재사용하여 응답 유실 시 중복 업무 처리를 방지한다.
export async function dashboardMutation<T = Record<string, unknown>>(
  action: DashboardAction,
  body: object,
): Promise<MutationResult<T>> {
  if (!currentRunId) throw Error("서버 실행 정보를 기다리는 중입니다.");
  const payload = JSON.stringify({
    id: crypto.randomUUID(),
    clientId,
    runId: currentRunId,
    body,
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`/api/dashboard/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        signal: AbortSignal.timeout(10000),
        redirect: "error",
      });
      if (
        attempt < 2 &&
        [408, 425, 429, 500, 502, 503, 504].includes(response.status)
      ) {
        const retryAfter = response.headers.get("Retry-After");
        await response.body?.cancel();
        await waitRetry(attempt, retryAfter);
        continue;
      }
      let data;
      try {
        data = await response.json();
      } catch (error) {
        if (response.ok) throw error;
        data = { error: `HTTP ${response.status}` };
      }
      return { status: response.status, data };
    } catch (error) {
      if (attempt === 2) throw error;
      await waitRetry(attempt);
    }
  }
  throw Error("서버 응답을 확인하지 못했습니다.");
}

function waitRetry(attempt: number, retryAfter?: string | null) {
  const base = 1000 * 2 ** attempt;
  const seconds = Number(retryAfter);
  const requested =
    retryAfter == null
      ? 0
      : Number.isFinite(seconds)
        ? seconds * 1000
        : Math.max(0, Date.parse(retryAfter) - Date.now()) || 0;
  return new Promise((resolve) =>
    setTimeout(
      resolve,
      Math.max(
        base / 2 + (Math.random() * base) / 2,
        Math.min(requested, 300000),
      ),
    ),
  );
}

let screenSubscriptionQueue = Promise.resolve();
function syncScreenSubscription() {
  const connection = screenSource;
  screenSubscriptionQueue = screenSubscriptionQueue
    .then(async () => {
      if (
        !connection ||
        connection !== screenSource ||
        !desiredScreenSeat ||
        !currentRunId ||
        connection.readyState !== EventSource.OPEN
      )
        return;
      await dashboardMutation("screen-share/subscribe", {
        seatId: desiredScreenSeat,
      });
    })
    .catch(() => {
      /* 다음 연결에서 화면 선택을 다시 동기화한다. */
    });
}

export function subscribeScreen(seatId: string | null) {
  desiredScreenSeat = seatId;
  if (remoteDashboard) {
    if (seatId === remoteScreenSeat && stopRemoteScreenPolling) return;
    stopRemoteScreenPolling?.();
    stopRemoteScreenPolling = null;
    remoteScreenSeat = null;
    if (seatId && currentRunId) {
      remoteScreenSeat = seatId;
      stopRemoteScreenPolling = startScreenPolling(
        seatId,
        (frame) => publish("screen:frame", frame),
        () => publish("screen:disconnect"),
      );
    }
    return;
  }
  if (!seatId) {
    screenSource?.close();
    screenSource = null;
    return;
  }
  if (!screenSource) {
    const connection = new EventSource(
      `/api/dashboard/events?clientId=${encodeURIComponent(clientId)}&channel=screen`,
    );
    screenSource = connection;
    connection.addEventListener("screen:ready", () => {
      if (screenSource === connection) syncScreenSubscription();
    });
    connection.addEventListener(
      "screen:frame",
      (event: MessageEvent<string>) => {
        if (screenSource !== connection) return;
        try {
          publish("screen:frame", JSON.parse(event.data));
        } catch {
          /* 잘못된 화면 프레임은 건너뛴다. */
        }
      },
    );
    connection.onerror = () => {
      if (screenSource === connection) publish("screen:disconnect");
    };
  } else syncScreenSubscription();
}
