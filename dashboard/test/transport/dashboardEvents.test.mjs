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

test("socket reconnect waits for a full snapshot without HTTP polling", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 1);
  const originals = {
    window: globalThis.window,
    WebSocket: globalThis.WebSocket,
    fetch: globalThis.fetch,
  };
  const sockets = [],
    requests = [];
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
  globalThis.window = {
    location: { href: "http://localhost:3000/dashboard/" },
  };
  globalThis.WebSocket = FakeSocket;
  globalThis.fetch = async (path) => {
    requests.push(path);
    return Response.json({ frame: null });
  };
  t.after(() => {
    dashboardEvents.disconnect();
    Object.assign(globalThis, originals);
  });
  dashboardEvents.connect();
  sockets[0].onerror();
  assert.equal(dashboardEvents.connected, false);
  t.mock.timers.tick(5000);
  assert.equal(sockets.length, 2);
  for (const event of snapshot("second")) sockets[1].receive(event);
  assert.equal(dashboardEvents.connected, false);
  sockets[1].receive({ event: "realtime:ready" });
  assert.equal(dashboardEvents.connected, true);
  assert.deepEqual(requests, []);
  subscribeScreen("online-1");
  await tick();
  assert.equal(requests.length, 1);
  sockets[1].receive({
    event: "screen:frame-available",
    payload: { seatId: "online-1" },
  });
  await tick();
  assert.equal(requests.length, 2);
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
    if (path.includes("/snapshot"))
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
  t.mock.timers.tick(5000);
  ready(sockets[1], "new-run");
  await tick();
  respondToOldRequest(Response.json({ ok: true }));
  await rejection;
});

test("HTTP attachment routing, oversized RPC fallback and poll-only state preserve connection", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const originals = {
    window: globalThis.window,
    WebSocket: globalThis.WebSocket,
    fetch: globalThis.fetch,
  };
  const sockets = [];
  const calls = [];
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      sockets.push(this);
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
      this.dispatchEvent(new Event("close"));
    }
    receive(event) {
      const message = new MessageEvent("message", {
        data: JSON.stringify(event),
      });
      this.onmessage?.(message);
      this.dispatchEvent(message);
    }
    send(payload) {
      const request = JSON.parse(payload);
      calls.push({
        transport: "socket",
        action: request.action,
        id: request.packet.id,
      });
      this.receive({
        event: "rpc:result",
        requestId: request.requestId,
        status: 413,
        data: { code: "REALTIME_HTTP_REQUIRED" },
      });
    }
  }
  globalThis.window = { location: { href: "http://localhost:5173/" } };
  globalThis.WebSocket = FakeSocket;
  globalThis.fetch = async (path, options) => {
    if (path.includes("/snapshot"))
      return Response.json({
        runId: "run",
        cursor: 0,
        reset: true,
        events: snapshot("run"),
      });
    const packet = JSON.parse(options.body);
    calls.push({
      transport: "http",
      action: path.split("/api/dashboard/")[1],
      id: packet.id,
    });
    return Response.json({ image: "test" });
  };
  t.after(() => {
    dashboardEvents.disconnect();
    Object.assign(globalThis, originals);
  });
  dashboardEvents.connect();
  const socket = sockets[0];
  for (const event of snapshot("run")) socket.receive(event);
  socket.receive({ event: "realtime:ready", rpc: true, actions: ["ping"] });
  assert.equal(
    (await dashboardMutation("attachment", { id: "image" })).status,
    200,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].transport, "http");
  assert.equal((await dashboardMutation("ping", {})).status, 200);
  assert.deepEqual(
    calls.slice(1).map(({ transport }) => transport),
    ["socket", "http"],
  );
  assert.equal(calls[1].id, calls[2].id);
  socket.receive({ event: "realtime:snapshot-required" });
  await tick();
  assert.equal(dashboardEvents.connected, true);
  assert.equal(dashboardEvents.socketConnected, true);
  socket.receive({ event: "realtime:heartbeat" });
  t.mock.timers.tick(30000);
  await tick();
  assert.equal(sockets.length, 1);
  assert.equal(socket.readyState, 1);
});
