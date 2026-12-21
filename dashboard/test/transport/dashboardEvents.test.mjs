import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dashboardEvents,
  dashboardMutation,
  subscribeScreen,
} from "../../src/shared/dashboardEvents.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));
function snapshot(runId) {
  return [
    { event: "server-run", payload: { id: runId } },
    ...[
      "seat-layout",
      "students",
      "help-requests",
      "online-questions",
      "activity-logs-changed",
    ].map((event) => ({ event, payload: [] })),
  ];
}

test("fallback remains online during failed reconnect, then swaps only after a full snapshot", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 1);
  const originals = {
    window: globalThis.window,
    WebSocket: globalThis.WebSocket,
    fetch: globalThis.fetch,
  };
  const sockets = [];
  const requests = [];
  const notices = [];
  class FakeSocket {
    constructor() {
      sockets.push(this);
    }
    close() {
      this.onclose?.();
    }
    receive(event) {
      this.onmessage?.({ data: JSON.stringify(event) });
    }
  }
  globalThis.window = { location: { href: "http://localhost:5173/" } };
  globalThis.WebSocket = FakeSocket;
  globalThis.fetch = async (path) => {
    requests.push(path);
    if (path.includes("screen-frame"))
      return Response.json({
        seatId: "online-1",
        version: "none",
        frame: null,
      });
    return Response.json({
      runId: "first",
      cursor: 0,
      reset: !path.includes("cursor"),
      events: path.includes("cursor") ? [] : snapshot("first"),
    });
  };
  dashboardEvents.on("connect", () => notices.push("connect"));
  dashboardEvents.on("disconnect", () => notices.push("disconnect"));
  t.after(() => {
    dashboardEvents.disconnect();
    dashboardEvents.off("connect");
    dashboardEvents.off("disconnect");
    Object.assign(globalThis, originals);
  });

  dashboardEvents.connect();
  sockets[0].onerror();
  await tick();
  assert.equal(dashboardEvents.connected, true);
  assert.deepEqual(notices, ["disconnect", "connect"]);
  subscribeScreen("online-1");
  await tick();
  assert.ok(requests.some((path) => path.includes("screen-frame")));

  t.mock.timers.tick(5000);
  await tick();
  assert.equal(sockets.length, 2);
  sockets[1].onerror();
  assert.equal(dashboardEvents.connected, true);
  assert.deepEqual(notices, ["disconnect", "connect"]);

  t.mock.timers.tick(10000);
  await tick();
  assert.equal(sockets.length, 3);
  const candidate = sockets[2];
  for (const event of snapshot("second")) candidate.receive(event);
  assert.equal(notices.length, 2);
  candidate.receive({ event: "realtime:ready" });
  await tick();
  assert.equal(dashboardEvents.connected, true);
  assert.deepEqual(notices, ["disconnect", "connect", "connect"]);
  assert.equal(
    requests.filter(
      (path) => path.includes("screen-frame") && !path.includes("version"),
    ).length,
    2,
  );

  // 수신 정지 상태도 watchdog이 감지하고 폴링으로 복구한다.
  t.mock.timers.tick(40000);
  await tick();
  assert.equal(dashboardEvents.connected, true);
  assert.deepEqual(notices.slice(-2), ["disconnect", "connect"]);
  dashboardEvents.disconnect();
  t.mock.timers.tick(60000);
  assert.equal(dashboardEvents.connected, false);
});

test("cancelled signaling does not retry and a new run rejects old responses", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const originals = {
    window: globalThis.window,
    WebSocket: globalThis.WebSocket,
    fetch: globalThis.fetch,
  };
  const sockets = [];
  class FakeSocket {
    constructor() {
      sockets.push(this);
    }
    close() {
      this.onclose?.();
    }
    receive(event) {
      this.onmessage?.({ data: JSON.stringify(event) });
    }
  }
  function ready(socket, runId) {
    for (const event of snapshot(runId)) socket.receive(event);
    socket.receive({ event: "realtime:ready" });
  }
  globalThis.window = { location: { href: "http://localhost:5173/" } };
  globalThis.WebSocket = FakeSocket;
  t.after(() => {
    dashboardEvents.disconnect();
    Object.assign(globalThis, originals);
  });
  dashboardEvents.connect();
  ready(sockets[0], "initial");
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return new Response(null, { status: 503 });
  };
  // 시그널링 재시도는 컴포넌트의 조회 루프만 담당한다.
  const failedSignal = await dashboardMutation("screen-share/signal", {});
  assert.equal(failedSignal.status, 503);
  assert.equal(requests, 1);
  requests = 0;
  globalThis.fetch = async (_path, { signal }) => {
    requests++;
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
  };
  const controller = new AbortController();
  const cancelled = dashboardMutation(
    "screen-share/signal",
    {},
    { signal: controller.signal },
  );
  const cancellation = assert.rejects(cancelled, { name: "AbortError" });
  await tick();
  controller.abort();
  await cancellation;
  t.mock.timers.tick(30000);
  assert.equal(requests, 1);

  let respondToOldRequest;
  globalThis.fetch = async (path) => {
    if (path.includes("/poll"))
      return Response.json({
        runId: "new-run",
        cursor: 0,
        reset: true,
        events: snapshot("new-run"),
      });
    return new Promise((resolve) => {
      respondToOldRequest = resolve;
    });
  };
  const oldRequest = dashboardMutation("ping", {});
  const rejection = assert.rejects(oldRequest, /서버 실행이 변경/);
  await tick();
  sockets[0].onerror();
  await tick();
  respondToOldRequest(Response.json({ ok: true }));
  await rejection;
});
