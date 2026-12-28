import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import {
  dashboardReadSignal,
  DASHBOARD_READ_TIMEOUT_MS,
  LIVE_SOURCE_TIMEOUT_MS,
  LOG_EXPORT_TIMEOUT_MS,
} from "../../src/shared/dashboardReadTimeout.ts";

test("dashboard read deadlines allow longer tool calls and exports", () => {
  assert.equal(DASHBOARD_READ_TIMEOUT_MS, 10_000);
  assert.ok(LIVE_SOURCE_TIMEOUT_MS > 30_000);
  assert.ok(LOG_EXPORT_TIMEOUT_MS > LIVE_SOURCE_TIMEOUT_MS);
});

test("navigation cancels request immediately with original cancellation reason", () => {
  const controller = new AbortController();
  const requestSignal = dashboardReadSignal(controller.signal);
  const reason = Error("Seat changed");
  controller.abort(reason);
  assert.equal(requestSignal.aborted, true);
  assert.equal(requestSignal.reason, reason);
  assert.equal(dashboardReadSignal(controller.signal).reason, reason);
});

test("request timeout does not cancel the caller's lifecycle controller", async () => {
  const controller = new AbortController();
  const requestSignal = dashboardReadSignal(controller.signal, 10);
  // AbortSignal.timeout의 타이머와 별도로 테스트가 종료되지 않도록 유지하되, 완료 즉시 타이머를 정리한다.
  const deadlineGuard = new AbortController();
  try {
    await Promise.race([
      once(requestSignal, "abort"),
      delay(1000, undefined, { signal: deadlineGuard.signal }).then(() =>
        assert.fail("Deadline not enforced"),
      ),
    ]);
  } finally {
    deadlineGuard.abort();
  }
  assert.equal(requestSignal.reason.name, "TimeoutError");
  assert.equal(controller.signal.aborted, false);
});

test("export deadline also aborts consumption of a stalled response body", async (t) => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "application/x-ndjson" });
    response.write('{"event":"connected"}\n');
    // 헤더와 일부 데이터만 보내고 나머지 응답은 지연시킨다.
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const response = await fetch(
    `http://127.0.0.1:${server.address().port}/export`,
    { signal: dashboardReadSignal(undefined, 500) },
  );
  assert.equal(response.status, 200);
  await assert.rejects(response.blob(), (error) =>
    ["AbortError", "TimeoutError"].includes(error.name),
  );
});
