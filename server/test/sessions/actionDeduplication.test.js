import { test } from "node:test";
import assert from "node:assert/strict";
import { createActionDeduplication } from "../../src/http/actionDeduplication.js";

test("simultaneous retries share a result and retention begins at completion", async () => {
  let now = 0;
  let calls = 0;
  let complete;
  const cache = createActionDeduplication({ ttlMs: 100, clock: () => now });
  const operation = () => {
    calls++;
    return new Promise((resolve) => {
      complete = resolve;
    });
  };
  const first = cache.execute("request", operation);
  const second = cache.execute("request", operation);
  await Promise.resolve();
  assert.equal(calls, 1);
  now = 200;
  const result = { status: 200, data: { ok: true } };
  complete(result);
  assert.equal(await first, result);
  assert.equal(await second, result);
  now = 299;
  assert.equal(
    await cache.execute("request", () => assert.fail("retry executed")),
    result,
  );
  now = 300;
  const renewed = await cache.execute("request", () => ({ status: 201 }));
  assert.equal(renewed.status, 201);
  assert.equal(
    await cache.execute("request", () => assert.fail("retry executed")),
    renewed,
  );
});

test("retryable failures are never cached and completed entries remain bounded", async () => {
  const cache = createActionDeduplication({ maxEntries: 2 });
  for (const status of [408, 425, 429, 503]) {
    assert.equal(
      (await cache.execute("retry", () => ({ status }))).status,
      status,
    );
  }
  assert.equal(
    (await cache.execute("retry", () => ({ status: 200 }))).status,
    200,
  );
  await cache.execute("second", () => ({ status: 201 }));
  await cache.execute("third", () => ({ status: 202 }));
  assert.equal(
    (await cache.execute("retry", () => ({ status: 204 }))).status,
    204,
  );
});
