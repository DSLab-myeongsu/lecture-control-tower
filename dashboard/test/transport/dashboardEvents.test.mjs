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

test("socket failure falls back to HTTP polling and recovery stops polling with full resync", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 1);
  const originals = {
    window: globalThis.window,
    WebSocket: globalThis.WebSocket,
    fetch: globalThis.fetch,
  };
  const sockets = [],
    requests = [],
    deltas = [];
  let cursor = 1;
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
  globalThis.fetch = async (path, init) => {
    requests.push({ path: String(path), method: init?.method ?? "GET" });
    if (String(path).startsWith("/api/dashboard/snapshot")) {
      const url = new URL(String(path), "http://localhost");
      if (!url.searchParams.has("cursor")) {
        return Response.json({
          runId: "first",
          cursor: cursor,
          reset: true,
          events: snapshot("first"),
        });
      }
      cursor += 1;
      return Response.json({
        runId: "first",
        cursor,
        reset: false,
        events: [
          {
            event: "students:delta",
            payload: { upsert: [{ seatId: "seat-1" }], remove: [] },
          },
        ],
      });
    }
    if (String(path).startsWith("/api/dashboard/ping")) {
      return Response.json({ ok: true });
    }
    return Response.json({ frame: null });
  };
  const onDelta = (payload) => deltas.push(payload);
  dashboardEvents.on("students:delta", onDelta);
  t.after(() => {
    dashboardEvents.off("students:delta", onDelta);
    dashboardEvents.disconnect();
    Object.assign(globalThis, originals);
  });

  // 1. WebSocket 연결 실패 시 자동으로 HTTP Polling 대체 통신 전환
  dashboardEvents.connect();
  sockets[0].onerror();
  await tick();
  await tick();
  assert.equal(dashboardEvents.connected, true);
  assert.equal(dashboardEvents.socketConnected, false);
  assert.equal(dashboardEvents.transportMode, "polling");
  assert.equal(
    requests.filter((r) => r.path.startsWith("/api/dashboard/snapshot")).length,
    1,
  );

  // 2. Polling 대체 통신 중 일반 변경 요청은 HTTP로 정상 처리
  const mutation = await dashboardMutation("ping", { seatId: "seat-1" });
  assert.equal(mutation.status, 200);
  assert.equal(
    requests.some(
      (r) => r.path === "/api/dashboard/ping" && r.method === "POST",
    ),
    true,
  );

  // 3. Polling 주기 도래 시 커서 기반 증분 동기화 수행
  t.mock.timers.tick(3000);
  await tick();
  await tick();
  assert.equal(deltas.length, 1);

  // 4. WebSocket 재연결 및 복구 시 Polling 즉시 중단 및 전체 상태 동기화
  t.mock.timers.tick(2000);
  assert.equal(sockets.length, 2);
  for (const event of snapshot("second")) sockets[1].receive(event);
  sockets[1].receive({ event: "realtime:ready" });
  assert.equal(dashboardEvents.connected, true);
  assert.equal(dashboardEvents.socketConnected, true);
  assert.equal(dashboardEvents.transportMode, "socket");

  const snapshotCountAfterRecovery = requests.filter((r) =>
    r.path.startsWith("/api/dashboard/snapshot"),
  ).length;
  t.mock.timers.tick(10000);
  await tick();
  assert.equal(
    requests.filter((r) => r.path.startsWith("/api/dashboard/snapshot")).length,
    snapshotCountAfterRecovery,
    "WebSocket 복구 후 불필요한 HTTP Polling이 중단되어야 한다",
  );

  // 5. 실시간 화면 공유 프레임 알림은 기존 WebSocket 구조 그대로 동작
  subscribeScreen("online-1");
  await tick();
  const screenCount = requests.filter((r) =>
    r.path.startsWith("/api/dashboard/screen-frame"),
  ).length;
  assert.equal(screenCount, 1);
  sockets[1].receive({
    event: "screen:frame-available",
    payload: { seatId: "online-1" },
  });
  await tick();
  assert.equal(
    requests.filter((r) => r.path.startsWith("/api/dashboard/screen-frame"))
      .length,
    2,
  );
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

test("existing dashboard socket delivers survey:changed and reports:changed over wss on https", async (t) => {
  const originals = {
    window: globalThis.window,
    WebSocket: globalThis.WebSocket,
  };
  const urls = [];
  const sockets = [];
  class FakeSocket {
    constructor(url) {
      urls.push(String(url));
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
    location: { href: "https://dslab-teaching-assistant.com/dashboard/" },
  };
  globalThis.WebSocket = FakeSocket;
  const surveyEvents = [];
  const reportEvents = [];
  const offSurvey = dashboardEvents.on("survey:changed", (payload) =>
    surveyEvents.push(payload),
  );
  const offReports = dashboardEvents.on("reports:changed", (payload) =>
    reportEvents.push(payload),
  );
  t.after(() => {
    offSurvey();
    offReports();
    dashboardEvents.disconnect();
    Object.assign(globalThis, originals);
  });
  dashboardEvents.connect();
  assert.equal(
    urls[0],
    "wss://dslab-teaching-assistant.com/api/dashboard/socket?studentDelta=1&snapshotFallback=1",
  );
  for (const event of snapshot("prod-run")) sockets[0].receive(event);
  sockets[0].receive({ event: "realtime:ready" });
  sockets[0].receive({
    event: "survey:changed",
    payload: { type: "submitted", kind: "survey", course: "ai-agents" },
  });
  sockets[0].receive({
    event: "reports:changed",
    payload: { scope: "reports", reason: "completed", group: "g1" },
  });
  assert.deepEqual(surveyEvents, [
    { type: "submitted", kind: "survey", course: "ai-agents" },
  ]);
  assert.deepEqual(reportEvents, [
    { scope: "reports", reason: "completed", group: "g1" },
  ]);
});

test("disconnect detaches socket handlers and pagehide closes cleanly without duplicate sockets", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const originals = {
    window: globalThis.window,
    WebSocket: globalThis.WebSocket,
  };
  const sockets = [];
  const windowEvents = new Map();
  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 1;
    closeCalls = [];
    constructor() {
      sockets.push(this);
    }
    close(code) {
      this.closeCalls.push(code);
      this.readyState = 3;
      this.onclose?.();
    }
    receive(event) {
      this.onmessage?.({ data: JSON.stringify(event) });
    }
  }
  globalThis.window = {
    location: { href: "http://localhost:5173/dashboard/" },
    addEventListener(name, handler) {
      windowEvents.set(name, handler);
    },
    removeEventListener(name, handler) {
      if (windowEvents.get(name) === handler) windowEvents.delete(name);
    },
  };
  globalThis.WebSocket = FakeSocket;
  t.after(() => {
    dashboardEvents.disconnect();
    Object.assign(globalThis, originals);
  });

  dashboardEvents.connect();
  assert.equal(sockets.length, 1);
  for (const event of snapshot("run-1")) sockets[0].receive(event);
  sockets[0].receive({ event: "realtime:ready" });

  // pagehide 시 정상 종료 코드(1000)로 닫고 중복 재연결을 만들지 않는다.
  windowEvents.get("pagehide")?.();
  assert.deepEqual(sockets[0].closeCalls, [1000]);
  t.mock.timers.tick(10000);
  assert.equal(sockets.length, 1);

  // pageshow 시 단일 소켓으로 복구한다.
  windowEvents.get("pageshow")?.();
  assert.equal(sockets.length, 2);

  // disconnect 시 핸들러를 분리해 재연결을 예약하지 않는다.
  dashboardEvents.disconnect();
  t.mock.timers.tick(10000);
  assert.equal(sockets.length, 2);
  assert.equal(windowEvents.size, 0);
});

test("general CRUD mutations use HTTP while realtime actions fall back to HTTP with the same ID on socket drop", async (t) => {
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
      // 실시간 ping 전송 직후 소켓이 끊어지는 장애 상황을 재현한다.
      this.close();
    }
  }
  globalThis.window = {
    location: { href: "http://localhost:5173/dashboard/" },
  };
  globalThis.WebSocket = FakeSocket;
  globalThis.fetch = async (path, options) => {
    if (String(path).startsWith("/api/dashboard/snapshot")) {
      return Response.json({
        runId: "run-1",
        cursor: 1,
        reset: true,
        events: snapshot("run-1"),
      });
    }
    const packet = JSON.parse(options.body);
    calls.push({
      transport: "http",
      action: String(path).split("/api/dashboard/")[1],
      id: packet.id,
    });
    return Response.json({ ok: true });
  };
  t.after(() => {
    dashboardEvents.disconnect();
    Object.assign(globalThis, originals);
  });

  dashboardEvents.connect();
  for (const event of snapshot("run-1")) sockets[0].receive(event);
  sockets[0].receive({
    event: "realtime:ready",
    rpc: true,
    actions: ["seat-layout", "help-requests/start", "questions/tags", "ping"],
  });

  // 일반 등록·수정·삭제 요청은 WebSocket 연결 중에도 HTTP를 사용한다.
  assert.equal(
    (await dashboardMutation("seat-layout", { seats: [] })).status,
    200,
  );
  assert.equal(
    (await dashboardMutation("help-requests/start", { id: "h1" })).status,
    200,
  );
  assert.equal(
    (await dashboardMutation("questions/tags", { id: "q1", tags: [] })).status,
    200,
  );
  assert.deepEqual(
    calls.map(({ transport, action }) => [transport, action]),
    [
      ["http", "seat-layout"],
      ["http", "help-requests/start"],
      ["http", "questions/tags"],
    ],
  );

  // 실시간 ping은 WebSocket을 우선 시도하고 소켓 종료 시 동일 요청 ID로 즉시 HTTP 대체 전송한다.
  const pingResult = await dashboardMutation("ping", { seatId: "seat-1" });
  assert.equal(pingResult.status, 200);
  assert.deepEqual(
    calls.slice(3).map(({ transport, action }) => [transport, action]),
    [
      ["socket", "ping"],
      ["http", "ping"],
    ],
  );
  assert.equal(calls[3].id, calls[4].id);
});
