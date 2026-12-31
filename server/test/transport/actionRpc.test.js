import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatchRealtimeAction } from "../../src/realtime/actionRpc.js";
import { readJson, sendJson } from "../../src/http/json.js";

test("realtime action preserves authenticated headers and envelope", async () => {
  const packet = { id: "request", body: { seatId: "seat-1" } };
  const upgrade = { headers: { authorization: "Bearer test" }, socket: {} };
  const result = await dispatchRealtimeAction(
    async (request, response, mode) => {
      assert.equal(mode, "tunnel");
      assert.equal(request.url, "/api/student/heartbeat");
      assert.equal(request.headers.authorization, "Bearer test");
      assert.deepEqual(await readJson(request), packet);
      response.setHeader("Retry-After", "2");
      sendJson(response, 429, { error: "busy" });
    },
    upgrade,
    "tunnel",
    "student",
    { action: "heartbeat", packet },
  );
  assert.deepEqual(result, {
    status: 429,
    data: { error: "busy" },
    retryAfter: "2",
    errorCode: null,
  });

  const withErrorCode = await dispatchRealtimeAction(
    async (_request, response) => {
      response.lctErrorCode = "RATE_LIMITED";
      sendJson(response, 429, { error: "busy", code: "RATE_LIMITED" });
    },
    upgrade,
    "tunnel",
    "student",
    { action: "heartbeat", packet },
  );
  assert.equal(withErrorCode.errorCode, "RATE_LIMITED");
});
test("realtime action rejects cross-role and upload routes", async () => {
  for (const action of [
    "seat-layout",
    "work:chunk",
    "connect",
    "../heartbeat",
  ]) {
    const result = await dispatchRealtimeAction(
      () => assert.fail("unexpected dispatch"),
      {},
      "main",
      "student",
      { action, packet: {} },
    );
    assert.equal(result.status, 400);
  }
});

import { EventEmitter } from "node:events";
import { createRequestSlotLimiter } from "../../src/http/concurrencyLimit.js";

test("realtime action supports queued slot acquisition and socket close cleanup", async () => {
  const limiter = createRequestSlotLimiter({
    maxActive: 1,
    maxQueued: 2,
    queueTimeoutMs: 500,
  });
  const holder = new EventEmitter();
  assert.equal(await limiter.acquire(holder), true);

  const socket = new EventEmitter();
  socket.destroyed = false;
  const queued = dispatchRealtimeAction(
    async (_request, response) => {
      const acquired = await limiter.acquire(response);
      sendJson(response, acquired ? 200 : 429, { acquired });
      if (acquired) limiter.release();
    },
    { headers: {}, socket },
    "main",
    "student",
    { action: "help-request", packet: { id: "req-1", body: { seatId: "seat-1" } } },
  );

  // Release slot while RPC is queued: should succeed without throwing on response.once/off.
  limiter.release();
  const result = await queued;
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, { acquired: true });

  // Closing the underlying socket cancels a waiting slot cleanly.
  assert.equal(await limiter.acquire(holder), true);
  const closingSocket = new EventEmitter();
  closingSocket.destroyed = false;
  const cancelled = dispatchRealtimeAction(
    async (_request, response) => {
      const acquired = await limiter.acquire(response);
      sendJson(response, acquired ? 200 : 429, { acquired });
    },
    { headers: {}, socket: closingSocket },
    "main",
    "student",
    { action: "help-request", packet: { id: "req-2", body: { seatId: "seat-1" } } },
  );
  closingSocket.destroyed = true;
  closingSocket.emit("close");
  const cancelledResult = await cancelled;
  assert.equal(cancelledResult.status, 429);
  assert.deepEqual(cancelledResult.data, { acquired: false });
  limiter.release();
  limiter.close();
});
