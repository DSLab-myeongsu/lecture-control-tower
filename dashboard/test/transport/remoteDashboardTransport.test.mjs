import { test } from "node:test";
import assert from "node:assert/strict";
import {
  startDashboardPolling,
  startScreenPolling,
} from "../../src/shared/remoteDashboardTransport.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("dashboard poll preserves cursor, resets after failure and cancels timers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const originalFetch = globalThis.fetch;
  const requests = [];
  const results = [];
  let disconnects = 0;
  globalThis.fetch = async (path) => {
    requests.push(path);
    if (requests.length === 2) throw Error("Network failed");
    return Response.json({ runId: "run", cursor: 7, reset: true, events: [] });
  };
  const stop = startDashboardPolling({
    onEvents: (result) => results.push(result),
    onDisconnect: () => disconnects++,
  });
  t.after(() => {
    stop();
    globalThis.fetch = originalFetch;
  });
  await tick();
  assert.equal(results.length, 1);
  t.mock.timers.tick(1000);
  await tick();
  assert.match(requests[1], /runId=run&cursor=7/);
  assert.equal(disconnects, 1);
  t.mock.timers.tick(2000);
  await tick();
  assert.equal(requests[2], "/api/dashboard/poll?studentDelta=1");
  assert.equal(results.length, 2);
  stop();
  t.mock.timers.tick(10000);
  assert.equal(requests.length, 3);
});

test("screen poll requests new frames independently and skips unchanged versions", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const originalFetch = globalThis.fetch;
  const requests = [];
  const frames = [];
  globalThis.fetch = async (path) => {
    requests.push(path);
    return requests.length === 2
      ? new Response(null, { status: 204 })
      : Response.json({
          seatId: "online-1",
          version: requests.length === 1 ? "frame-1" : "none",
          frame: requests.length === 1 ? "test" : null,
        });
  };
  const stop = startScreenPolling(
    "online-1",
    (frame) => frames.push(frame),
    () => assert.fail("unexpected disconnection"),
  );
  t.after(() => {
    stop();
    globalThis.fetch = originalFetch;
  });
  await tick();
  assert.equal(frames.length, 1);
  t.mock.timers.tick(350);
  await tick();
  assert.match(requests[1], /seatId=online-1&version=frame-1/);
  assert.equal(frames.length, 1);
  t.mock.timers.tick(350);
  await tick();
  assert.equal(frames[1].frame, null);
  stop();
  t.mock.timers.tick(10000);
  assert.equal(requests.length, 3);
});

test("consecutive polling failures back off and recovery restores the normal interval", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 1);
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  let disconnects = 0;
  globalThis.fetch = async () => {
    if (++attempts <= 2) throw Error("Network failed");
    return Response.json({ runId: "run", cursor: 0, reset: true, events: [] });
  };
  const stop = startDashboardPolling({
    onEvents() {},
    onDisconnect() {
      disconnects++;
    },
  });
  t.after(() => {
    stop();
    globalThis.fetch = originalFetch;
  });
  await tick();
  t.mock.timers.tick(1999);
  assert.equal(attempts, 1);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(attempts, 2);
  assert.equal(disconnects, 1);
  t.mock.timers.tick(3999);
  assert.equal(attempts, 2);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(attempts, 3);
  t.mock.timers.tick(1000);
  await tick();
  assert.equal(attempts, 4);
});
