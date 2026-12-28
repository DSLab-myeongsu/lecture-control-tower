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
