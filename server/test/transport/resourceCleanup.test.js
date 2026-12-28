import test from "node:test";
import assert from "node:assert/strict";

import { createActionDeduplication } from "../../src/http/actionDeduplication.js";
import { createAuthRateLimit } from "../../src/services/authRateLimit.js";
import { createRequestHandler } from "../../src/http/requestHandler.js";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";

test("actionDeduplication.clear drops cached responses", async () => {
  const dedup = createActionDeduplication();
  let calls = 0;
  const first = await dedup.execute("k1", () => ({
    status: 200,
    data: { count: ++calls },
  }));
  const cached = await dedup.execute("k1", () => ({
    status: 200,
    data: { count: ++calls },
  }));
  assert.deepEqual(first, cached);
  assert.equal(calls, 1);

  dedup.clear();
  const afterClear = await dedup.execute("k1", () => ({
    status: 200,
    data: { count: ++calls },
  }));
  assert.equal(afterClear.data.count, 2);
});

test("authRateLimit.clear resets accumulated failure counters", () => {
  const limiter = createAuthRateLimit({ maxFailures: 2, windowMs: 60_000 });
  limiter.fail("127.0.0.1");
  limiter.fail("127.0.0.1");
  assert.ok(limiter.retryAfter("127.0.0.1") > 0);

  limiter.clear();
  assert.equal(limiter.retryAfter("127.0.0.1"), 0);
});

test("requestHandler.prune evicts expired pendingDiagnosisSnapshots", () => {
  const now = Date.now();
  const student = {
    seatId: "seat-1",
    telemetrySessionId: "sess-1",
    pendingDiagnosisSnapshots: new Map([
      ["expired-token", { snapshot: { id: "old" }, expiresAt: now - 1000 }],
      ["active-token", { snapshot: { id: "new" }, expiresAt: now + 60_000 }],
    ]),
  };
  const students = new Map([["seat-1", student]]);
  const handler = createRequestHandler({
    students,
    telemetryStore: {},
    activityLogs: { run: { id: "run-1" } },
    helpRequests: {},
    errorAnalyzer: { configured: () => false },
    analysisSettings: { get: () => ({}) },
    log: () => {},
    notify: () => {},
  });

  handler.prune();
  assert.equal(student.pendingDiagnosisSnapshots.has("expired-token"), false);
  assert.equal(student.pendingDiagnosisSnapshots.has("active-token"), true);
  handler.close();
});

test("errorAnalyzer.close safely clears pending approval resources", () => {
  const analyzer = createErrorAnalyzer({ apiKey: "" });
  assert.equal(typeof analyzer.close, "function");
  assert.doesNotThrow(() => analyzer.close());
});
