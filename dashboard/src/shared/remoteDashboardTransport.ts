export type DashboardEvent = { event: string; payload: unknown };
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
const MAX_POLL_RETRY_MS = 30_000;

export function retryInterval(
  baseMs: number,
  failures: number,
  random = Math.random,
) {
  const maximum = Math.min(
    MAX_POLL_RETRY_MS,
    baseMs * 2 ** Math.min(failures, 10),
  );
  return maximum * (0.75 + random() * 0.25);
}

function pollRequest(
  path: string,
  params: URLSearchParams,
  signal: AbortSignal,
) {
  return fetch(`${path}?${params}`, {
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
  });
}

// 변경 알림이 도착한 경우에만 HTTP를 조회한다. 진행 중 수신한 알림은 한 번으로 합친다.
function snapshotSync(
  request: (signal: AbortSignal) => Promise<void>,
  onDisconnect: () => void,
) {
  const controller = new AbortController();
  let running = false;
  let dirty = false;
  const refresh = async () => {
    dirty = true;
    if (running || controller.signal.aborted) return;
    running = true;
    try {
      while (dirty && !controller.signal.aborted) {
        dirty = false;
        await request(controller.signal);
      }
    } catch {
      if (!controller.signal.aborted) onDisconnect();
    } finally {
      running = false;
    }
  };
  return {
    refresh: () => {
      void refresh();
    },
    stop: () => controller.abort(),
  };
}
export function startDashboardSnapshotSync({
  onEvents,
  onDisconnect,
}: PollCallbacks) {
  let cursor: number | undefined;
  let runId: string | undefined;
  return snapshotSync(async (signal) => {
    const params = new URLSearchParams({ studentDelta: "1" });
    if (runId && cursor !== undefined) {
      params.set("runId", runId);
      params.set("cursor", String(cursor));
    }
    const response = await pollRequest(
      "/api/dashboard/snapshot",
      params,
      signal,
    );
    if (!response.ok) throw Error("Dashboard snapshot failed");
    const result: PollResponse = await response.json();
    if (signal.aborted) return;
    runId = result.runId;
    cursor = result.cursor;
    onEvents(result);
  }, onDisconnect);
}
export function startScreenSnapshotSync(
  seatId: string,
  onFrame: (frame: ScreenFrame) => void,
  onDisconnect: () => void,
) {
  let version: string | undefined;
  const sync = snapshotSync(async (signal) => {
    const params = new URLSearchParams({ seatId });
    if (version !== undefined) params.set("version", version);
    const response = await pollRequest(
      "/api/dashboard/screen-frame",
      params,
      signal,
    );
    if (response.status === 204) return;
    if (!response.ok) throw Error("Screen frame failed");
    const frame: ScreenFrame = await response.json();
    if (signal.aborted) return;
    version = frame.version;
    onFrame(frame);
  }, onDisconnect);
  sync.refresh();
  return sync;
}
