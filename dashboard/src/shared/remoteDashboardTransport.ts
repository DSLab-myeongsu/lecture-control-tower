type DashboardEvent = { event: string; payload: unknown };
type PollResponse = {
  runId: string;
  cursor: number;
  reset: boolean;
  events: DashboardEvent[];
};
type ScreenFrame = { seatId: string; version: string; frame: string | null };

type PollCallbacks = {
  onEvents: (response: PollResponse) => void;
  onDisconnect: () => void;
};

const REQUEST_TIMEOUT_MS = 10_000;

// 응답이 끝난 후 다음 요청을 예약하고, 종료 시 진행 중인 요청과 타이머를 함께 해제한다.
function startPolling(
  intervalMs: number,
  request: (signal: AbortSignal) => Promise<void>,
  onDisconnect: () => void,
) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function poll() {
    if (controller.signal.aborted) return;
    try {
      await request(controller.signal);
    } catch {
      if (!controller.signal.aborted) onDisconnect();
    } finally {
      if (!controller.signal.aborted) timer = setTimeout(poll, intervalMs);
    }
  }

  void poll();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}

function pollRequest(
  path: string,
  params: URLSearchParams,
  signal: AbortSignal,
) {
  return fetch(`${path}?${params}`, {
    cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
}

export function startDashboardPolling({
  onEvents,
  onDisconnect,
}: PollCallbacks) {
  let cursor: number | undefined;
  let runId: string | undefined;

  return startPolling(
    1000,
    async (signal) => {
      const params = new URLSearchParams();
      if (cursor !== undefined && runId) {
        params.set("runId", runId);
        params.set("cursor", String(cursor));
      }
      const response = await pollRequest("/api/dashboard/poll", params, signal);
      if (!response.ok)
        throw new Error(`Dashboard poll: HTTP ${response.status}`);
      const result: PollResponse = await response.json();
      if (signal.aborted) return;
      cursor = result.cursor;
      runId = result.runId;
      onEvents(result);
    },
    () => {
      cursor = undefined;
      runId = undefined;
      onDisconnect();
    },
  );
}

export function startScreenPolling(
  seatId: string,
  onFrame: (frame: ScreenFrame) => void,
  onDisconnect: () => void,
) {
  let version: string | undefined;

  return startPolling(
    350,
    async (signal) => {
      const params = new URLSearchParams({ seatId });
      if (version !== undefined) params.set("version", version);
      const response = await pollRequest(
        "/api/dashboard/screen-frame",
        params,
        signal,
      );
      if (response.status === 204) return;
      if (!response.ok) throw new Error(`Screen poll: HTTP ${response.status}`);
      const frame: ScreenFrame = await response.json();
      if (signal.aborted) return;
      version = frame.version;
      onFrame(frame);
    },
    () => {
      version = undefined;
      onDisconnect();
    },
  );
}
