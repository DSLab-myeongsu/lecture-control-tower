import { setTimeout as delay } from "node:timers/promises";

// 고정 도메인이 이전 실행이나 다른 서버로 연결된 경우 준비 완료로 판단하지 않는다.
export async function waitForServiceReady(
  serverUrl,
  {
    expectedRunId,
    isStopping = () => false,
    fetchHealth = fetch,
    wait = delay,
    maxAttempts = 120,
  } = {},
) {
  const healthUrl = new URL("/api/health", serverUrl).href;
  for (let attempt = 0; attempt < maxAttempts && !isStopping(); attempt++) {
    try {
      const response = await fetchHealth(healthUrl, {
        signal: AbortSignal.timeout(1000),
        cache: "no-store",
        redirect: "error",
      });
      if (!response.ok) await response.body?.cancel();
      else {
        const health = await response.json();
        if (
          health.ok === true &&
          health.service === "lecture-control-tower" &&
          typeof health.runId === "string" &&
          health.runId.length > 0 &&
          (expectedRunId === undefined || health.runId === expectedRunId)
        )
          return health.runId;
      }
    } catch {}
    if (attempt + 1 < maxAttempts && !isStopping()) await wait(500);
  }
  if (isStopping()) throw new Error("Startup cancelled");
  throw new Error(`Service not ready: ${healthUrl}`);
}
