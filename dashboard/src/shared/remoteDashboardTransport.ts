export type DashboardEvent = { event: string; payload: unknown };
type PollResponse = {
  runId: string;
  cursor: number;
  reset: boolean;
  events: DashboardEvent[];
};
type ScreenFrame = {
  seatId: string;
  version: string;
  frame: string | null;
  frameBlob?: Blob | null;
};

type PollCallbacks = {
  onEvents: (response: PollResponse) => void;
  onDisconnect: () => void;
};

import { DASHBOARD_READ_TIMEOUT_MS } from "./dashboardReadTimeout.ts";

const REQUEST_TIMEOUT_MS = DASHBOARD_READ_TIMEOUT_MS;
const MAX_POLL_RETRY_MS = 30_000;

export function parseRetryAfterMs(value: string | null) {
  if (value == null) return 0;
  const seconds = Number(value);
  return (
    Math.max(
      0,
      Number.isFinite(seconds)
        ? seconds * 1000
        : Date.parse(value) - Date.now(),
    ) || 0
  );
}

export function retryInterval(
  baseMs: number,
  failures: number,
  random = Math.random,
  maxMs = MAX_POLL_RETRY_MS,
) {
  const maximum = Math.min(maxMs, baseMs * 2 ** Math.min(failures, 10));
  return maximum * (0.75 + random() * 0.25);
}

function pollRequest(
  path: string,
  params: URLSearchParams,
  signal: AbortSignal,
  headers?: HeadersInit,
) {
  return fetch(`${path}?${params}`, {
    cache: "no-store",
    redirect: "error",
    ...(headers ? { headers } : {}),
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
export async function decodeScreenFrameResponse(
  seatId: string,
  response: Response,
  signal?: AbortSignal,
): Promise<ScreenFrame | null> {
  const contentType = response.headers?.get("content-type") ?? "";
  if (contentType.toLowerCase().startsWith("image/jpeg")) {
    const nextVersion = response.headers?.get("x-lct-frame-version") ?? "";
    const frameBlob = await response.blob();
    if (signal?.aborted) return null;
    return { seatId, version: nextVersion, frame: null, frameBlob };
  }
  const frame: ScreenFrame = await response.json();
  if (signal?.aborted) return null;
  return frame;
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
      { Accept: "image/jpeg, application/json" },
    );
    if (response.status === 204) return;
    if (!response.ok) throw Error("Screen frame failed");
    const decoded = await decodeScreenFrameResponse(seatId, response, signal);
    if (!decoded) return;
    version = decoded.version;
    onFrame(decoded);
  }, onDisconnect);
  sync.refresh();
  return sync;
}
