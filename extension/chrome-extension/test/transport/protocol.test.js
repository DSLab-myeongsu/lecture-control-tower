import test from "node:test";
import assert from "node:assert/strict";
import {
  closeRealtime,
  ensureRealtime,
  isRealtimeConnected,
  normalizeServer,
  post,
  isServerShutdown,
  realtimePost,
  setRealtimeHandlers,
  hostPermission,
} from "../../src/protocol.js";
const identity = {
  serverUrl: "http://127.0.0.1:3000",
  clientId: crypto.randomUUID(),
  seatId: "online-1",
  runId: crypto.randomUUID(),
  ticket: "a".repeat(43),
};

test("external plain HTTP, URL credentials are rejected", () => {
  for (const value of [
    "http://example.com",
    "https://a:b@example.com",
    "https://example.com/path",
  ])
    assert.throws(() => normalizeServer(value));
  assert.deepEqual(hostPermission(identity.serverUrl), {
    origins: ["http://127.0.0.1/*"],
  });
});
test("paired actions send scoped identity and bearer token without URL credentials", async () => {
  const requestId = crypto.randomUUID();
  await post(
    identity,
    "questions/send",
    { text: "질문" },
    requestId,
    undefined,
    async (url, init) => {
      assert.equal(url, identity.serverUrl + "/api/student/questions/send");
      assert.equal(init.headers.Authorization, "Bearer " + identity.ticket);
      assert.equal(init.redirect, "error");
      const packet = JSON.parse(init.body);
      assert.equal(packet.id, requestId);
      assert.equal(packet.body.clientId, identity.clientId);
      assert.equal(packet.runId, identity.runId);
      return Response.json({ ok: true });
    },
  );
});
test("connect preserves Unicode common code and signals server errors", async () => {
  await assert.rejects(
    post(
      identity,
      "connect",
      { chromeOwner: true },
      crypto.randomUUID(),
      "한글 코드",
      async (_, init) => {
        assert.equal(
          Buffer.from(
            init.headers["X-LCT-Access-Code-Base64"],
            "base64",
          ).toString(),
          "한글 코드",
        );
        return Response.json({ error: "occupied" }, { status: 409 });
      },
    ),
    { status: 409, message: "occupied" },
  );
});

test("Chrome realtime RPC reuses a scoped socket and sends no credentials in the URL", async (t) => {
  const sockets = [];
  const messages = [];
  const original = globalThis.WebSocket;
  class FakeSocket {
    static OPEN = 1;
    constructor(url, protocols) {
      assert.equal(
        String(url),
        "ws://127.0.0.1:3000/api/student/companion-socket",
      );
      assert.deepEqual(protocols, [
        "lct-session",
        identity.seatId,
        identity.clientId,
        identity.runId,
        identity.ticket,
      ]);
      this.readyState = 1;
      sockets.push(this);
      queueMicrotask(() => this.onopen());
    }
    send(text) {
      const message = JSON.parse(text);
      messages.push(message);
      queueMicrotask(() =>
        this.onmessage({
          data: JSON.stringify({
            event: "rpc:result",
            requestId: message.requestId,
            status: 200,
            data: { ok: true },
          }),
        }),
      );
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = FakeSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  const httpCalls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/api/health")) return Response.json({ ok: true });
    httpCalls.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json({ ok: true });
  });
  const session = { ...identity, sessionToken: identity.ticket };
  const questionId = crypto.randomUUID();
  assert.equal(
    (
      await realtimePost(
        session,
        "questions/send",
        { text: "question" },
        questionId,
      )
    ).ok,
    true,
  );
  assert.equal(httpCalls.length, 1);
  assert.ok(httpCalls[0].url.endsWith("/api/student/questions/send"));
  assert.equal(httpCalls[0].body.id, questionId);

  const signalId = crypto.randomUUID();
  assert.equal(
    (
      await realtimePost(
        session,
        "chrome/signal",
        { signal: "green" },
        signalId,
      )
    ).ok,
    true,
  );
  assert.equal((await realtimePost(session, "chrome/state")).ok, true);
  assert.equal(sockets.length, 1);
  assert.equal(messages[0].packet.id, signalId);
  assert.equal(messages[0].packet.runId, identity.runId);
  assert.equal(messages[0].packet.body.seatId, identity.seatId);
  await realtimePost(session, "disconnect");
  assert.equal(sockets[0].readyState, 3);
});

test("changing client identity isolates old websocket responses from new requests", async (t) => {
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      sockets.push(this);
      queueMicrotask(() => this.onopen());
    }
    send(text) {
      this.packet = JSON.parse(text);
    }
    close() {
      this.readyState = 3;
    }
    reply(data, requestId = this.packet.requestId) {
      this.onmessage?.({
        data: JSON.stringify({
          event: "rpc:result",
          requestId,
          status: 200,
          data,
        }),
      });
    }
  }
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  t.after(() => {
    globalThis.WebSocket = originalWebSocket;
  });
  const session = { ...identity, sessionToken: identity.ticket };
  const first = realtimePost(session, "chrome/signal", { signal: "green" });
  const firstRejection = assert.rejects(first, /실시간 연결이 종료/);
  await new Promise(setImmediate);
  const secondSession = { ...session, clientId: crypto.randomUUID() };
  const second = realtimePost(secondSession, "chrome/signal", {
    signal: "red",
  });
  await firstRejection;
  await new Promise(setImmediate);
  assert.equal(sockets.length, 2);
  sockets[0].reply({ signal: "green" }, sockets[1].packet.requestId);
  sockets[1].reply({ signal: "red" });
  assert.deepEqual(await second, { signal: "red" });
  await realtimePost(secondSession, "disconnect");
});

test("Chrome state retries over HTTP after an established socket drops or times out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
  const sockets = [];
  const original = globalThis.WebSocket;
  class FakeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      sockets.push(this);
      queueMicrotask(() => this.onopen());
    }
    send(text) {
      this.packet = JSON.parse(text);
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = FakeSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/api/health")) return Response.json({ ok: true });
    requests.push({ url, packet: JSON.parse(init.body) });
    return Response.json({ seatNumber: 1 });
  });
  const session = { ...identity, sessionToken: identity.ticket };
  const firstId = crypto.randomUUID();
  const first = realtimePost(session, "chrome/state", {}, firstId);
  await new Promise(setImmediate);
  sockets[0].onclose();
  assert.equal((await first).seatNumber, 1);
  assert.equal(requests[0].packet.id, firstId);

  const cooldownId = crypto.randomUUID();
  assert.equal(
    (await realtimePost(session, "chrome/state", {}, cooldownId)).seatNumber,
    1,
  );
  assert.equal(sockets.length, 1, "대기 중에는 HTTP 상태 조회만 사용한다");
  assert.equal(requests[1].packet.id, cooldownId);
  t.mock.timers.tick(5_000);
  const secondId = crypto.randomUUID();
  const second = realtimePost(session, "chrome/state", {}, secondId);
  await new Promise(setImmediate);
  t.mock.timers.tick(10_000);
  assert.equal((await second).seatNumber, 1);
  assert.equal(requests[2].packet.id, secondId);

  await assert.rejects(
    realtimePost(session, "chrome/signal"),
    /다시 시도하는 중/,
  );
  assert.equal(sockets.length, 2);
  t.mock.timers.tick(10_000);
  const action = realtimePost(session, "chrome/signal", { signal: "green" });
  const rejection = assert.rejects(action, /실시간 연결이 종료/);
  await new Promise(setImmediate);
  sockets[2].onclose();
  await rejection;
  assert.equal(requests.length, 3, "변경 요청은 임의로 재전송하지 않는다");

  t.mock.timers.tick(20_000);
  const denied = realtimePost(session, "chrome/state");
  const deniedResult = assert.rejects(denied, { status: 403 });
  await new Promise(setImmediate);
  sockets[3].onmessage({
    data: JSON.stringify({
      event: "rpc:result",
      requestId: sockets[3].packet.requestId,
      status: 403,
      data: { error: "Session revoked" },
    }),
  });
  await deniedResult;
  assert.equal(requests.length, 3, "인증 거부 응답은 재시도하지 않는다");
  await realtimePost(session, "disconnect");
});

test("transient RPC server errors fall back only for reads and respect cooldown", async (t) => {
  const original = globalThis.WebSocket;
  const sockets = [];
  const requests = [];
  class FakeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      sockets.push(this);
      queueMicrotask(() => this.onopen());
    }
    send(text) {
      const { requestId } = JSON.parse(text);
      queueMicrotask(() =>
        this.onmessage({
          data: JSON.stringify({
            event: "rpc:result",
            requestId,
            status: 503,
            data: { error: "unavailable" },
          }),
        }),
      );
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = FakeSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/api/health")) return Response.json({ ok: true });
    requests.push(JSON.parse(init.body));
    return Response.json({ ok: true });
  });
  const session = {
    ...identity,
    sessionToken: identity.ticket,
    clientId: crypto.randomUUID(),
  };
  const id = crypto.randomUUID();
  assert.equal((await realtimePost(session, "chrome/state", {}, id)).ok, true);
  assert.equal(requests[0].id, id);
  assert.equal(sockets[0].readyState, 3);
  await realtimePost(session, "chrome/state");
  assert.equal(sockets.length, 1);
  await assert.rejects(
    realtimePost(session, "chrome/signal"),
    /다시 시도하는 중/,
  );
  assert.equal(sockets.length, 1);
  assert.equal(requests.length, 2);
  await realtimePost(session, "disconnect");
});

test("chrome/screen-share/frame always bypasses WebSocket RPC and uses HTTP POST", async (t) => {
  const original = globalThis.WebSocket;
  let socketOpened = 0;
  class FailIfUsedSocket {
    static OPEN = 1;
    constructor() {
      socketOpened++;
      throw Error("WebSocket must not be used for chrome/screen-share/frame");
    }
  }
  globalThis.WebSocket = FailIfUsedSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ url, packet: JSON.parse(init.body) });
    return Response.json({ ok: true });
  });
  const session = { ...identity, sessionToken: identity.ticket };
  const id = crypto.randomUUID();
  const result = await realtimePost(
    session,
    "chrome/screen-share/frame",
    { shareId: "share-1", frame: "AA==" },
    id,
  );
  assert.equal(result.ok, true);
  assert.equal(socketOpened, 0);
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    identity.serverUrl + "/api/student/chrome/screen-share/frame",
  );
  assert.equal(requests[0].packet.id, id);
  assert.equal(requests[0].packet.body.shareId, "share-1");
  assert.equal(requests[0].packet.body.frame, "AA==");
});

test("ensureRealtime uses wss on https, dispatches survey:completed, and tracks open state", async (t) => {
  const original = globalThis.WebSocket;
  const urls = [];
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    constructor(url) {
      urls.push(String(url));
      this.readyState = 1;
      sockets.push(this);
      queueMicrotask(() => this.onopen?.());
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = FakeSocket;
  const opened = [];
  const events = [];
  setRealtimeHandlers({
    onOpen: (info) => opened.push(info),
    onEvent: (event, payload) => events.push({ event, payload }),
  });
  t.after(() => {
    closeRealtime();
    setRealtimeHandlers({});
    globalThis.WebSocket = original;
  });
  t.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/api/health")) return Response.json({ ok: true });
    return Response.json({ ok: true });
  });
  const prodSession = {
    ...identity,
    serverUrl: "https://dslab-teaching-assistant.com",
    sessionToken: identity.ticket,
  };
  ensureRealtime(prodSession);
  await new Promise(setImmediate);
  assert.equal(
    urls[0],
    "wss://dslab-teaching-assistant.com/api/student/companion-socket",
  );
  assert.equal(isRealtimeConnected(prodSession), true);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].reconnected, false);
  sockets[0].onmessage({
    data: JSON.stringify({ event: "realtime:heartbeat" }),
  });
  sockets[0].onmessage({
    data: JSON.stringify({
      event: "survey:completed",
      payload: {
        kind: "survey",
        course: "ai-agents",
        submissionId: "s".repeat(32),
      },
    }),
  });
  assert.deepEqual(events, [
    {
      event: "survey:completed",
      payload: {
        kind: "survey",
        course: "ai-agents",
        submissionId: "s".repeat(32),
      },
    },
  ]);
  closeRealtime();
  assert.equal(isRealtimeConnected(prodSession), false);
});

test("idempotent student mutations fall back to HTTP with the same request ID when WebSocket fails", async (t) => {
  const original = globalThis.WebSocket;
  const httpRequests = [];
  class FailingSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 3;
      queueMicrotask(() => this.onerror?.());
    }
    close() {
      this.readyState = 3;
    }
  }
  globalThis.WebSocket = FailingSocket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    httpRequests.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json({ ok: true });
  });
  const session = {
    ...identity,
    sessionToken: identity.ticket,
    clientId: crypto.randomUUID(),
  };
  const questionId = crypto.randomUUID();
  const helpId = crypto.randomUUID();
  assert.equal(
    (
      await realtimePost(
        session,
        "questions/send",
        { text: "질문" },
        questionId,
      )
    ).ok,
    true,
  );
  assert.equal(
    (await realtimePost(session, "help-request", {}, helpId)).ok,
    true,
  );
  assert.equal(httpRequests.length, 2);
  assert.equal(httpRequests[0].body.id, questionId);
  assert.equal(httpRequests[1].body.id, helpId);
  await realtimePost(session, "disconnect");
});

test("initial handshake failure and tunnel outage reconnect automatically without another popup request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
  t.mock.method(Math, "random", () => 0);
  const sockets = [];
  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor() {
      this.readyState = 0;
      sockets.push(this);
    }
    close() {
      this.readyState = 3;
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  const outages = [];
  const opened = [];
  setRealtimeHandlers({
    onClose: (info) => outages.push(info),
    onOpen: (info) => opened.push(info),
  });
  t.after(() => {
    closeRealtime();
    setRealtimeHandlers({});
    globalThis.WebSocket = original;
  });
  const session = {
    ...identity,
    serverUrl: "https://dslab-teaching-assistant.com",
    sessionToken: identity.ticket,
  };
  let httpStatus = 502;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({}, { status: httpStatus }),
  );

  // 서버가 502를 반환하는 동안에는 헬스체크 단계에서 차단되어 WebSocket 502 핸드셰이크를 생성하지 않는다.
  const first = realtimePost(session, "chrome/state");
  const rejected = assert.rejects(first, { status: 502 });
  await rejected;
  assert.equal(sockets.length, 0, "헬스체크 502 응답 시 WebSocket을 생성하지 않는다");
  assert.equal(outages.length, 1);
  ensureRealtime(session);
  await assert.rejects(
    realtimePost(session, "chrome/signal"),
    /다시 시도하는 중/,
  );
  assert.equal(sockets.length, 0);
  t.mock.timers.tick(3_749);
  await Promise.resolve();
  assert.equal(sockets.length, 0);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(sockets.length, 0, "서버가 여전히 502이면 WebSocket을 열지 않는다");

  // 서버가 복구(200)되면 다음 재연결 주기에 헬스체크 통과 후 WebSocket을 생성한다.
  httpStatus = 200;
  t.mock.timers.tick(7_500);
  await new Promise(setImmediate);
  assert.equal(sockets.length, 1);
  sockets[0].open();
  assert.equal(isRealtimeConnected(session), true);
  assert.equal(opened.length, 1);
  sockets[0].onmessage({
    data: JSON.stringify({ event: "realtime:heartbeat" }),
  });
  // 무응답 연결(하트비트 타임아웃)도 헬스체크 후 자동 재시도한다.
  t.mock.timers.tick(45_000);
  assert.equal(isRealtimeConnected(session), false);
  t.mock.timers.tick(3_750);
  await new Promise(setImmediate);
  assert.equal(sockets.length, 2);
  sockets[1].open();
  assert.equal(opened.at(-1).reconnected, true);

  sockets[1].onclose();
  closeRealtime();
  t.mock.timers.tick(120_000);
  await new Promise(setImmediate);
  assert.equal(
    sockets.length,
    2,
    "명시적으로 연결을 종료하면 재시도하지 않는다",
  );
});

test("switching sessions while connecting cancels the old handshake and timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
  const sockets = [];
  class ConnectingSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor() {
      this.readyState = 0;
      sockets.push(this);
    }
    close() {
      this.readyState = 3;
    }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = ConnectingSocket;
  t.after(() => {
    closeRealtime();
    globalThis.WebSocket = original;
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  const session = { ...identity, sessionToken: identity.ticket };
  const first = realtimePost(session, "chrome/signal");
  const rejected = assert.rejects(first, /실시간 연결이 종료/);
  await new Promise(setImmediate);
  ensureRealtime({ ...session, clientId: crypto.randomUUID() });
  await rejected;
  await new Promise(setImmediate);
  assert.equal(sockets[0].readyState, 3);
  assert.equal(sockets.length, 2);
  closeRealtime();
  t.mock.timers.tick(120_000);
  assert.equal(sockets.length, 2);
});

test("server shutdown (4001 SERVER_SHUTDOWN) enters standby without immediate reconnect, gates WebSocket on healthcheck, and reconnects when server returns", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 50_000 });
  const sockets = [];
  const closeEvents = [];
  const openEvents = [];
  class ShutdownSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    constructor() {
      this.readyState = 0;
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    close() {
      this.readyState = 3;
    }
  }
  const originalWs = globalThis.WebSocket;
  const originalFetch = globalThis.fetch;
  let healthStatus = 200;
  let healthCalls = 0;
  let nonHealthFetchCalls = 0;
  globalThis.WebSocket = ShutdownSocket;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/api/health")) {
      healthCalls += 1;
      return Response.json(
        { ok: healthStatus === 200 },
        { status: healthStatus },
      );
    }
    nonHealthFetchCalls += 1;
    throw new Error("HTTP fallback should not run during server shutdown");
  };
  t.after(() => {
    setRealtimeHandlers({});
    closeRealtime();
    globalThis.WebSocket = originalWs;
    globalThis.fetch = originalFetch;
  });

  const session = { ...identity, sessionToken: identity.ticket };
  setRealtimeHandlers({
    onClose: (info) => closeEvents.push(info),
    onOpen: (info) => openEvents.push(info),
  });
  ensureRealtime(session);
  await new Promise(setImmediate);
  assert.equal(healthCalls, 1);
  assert.equal(sockets.length, 1);
  sockets[0].open();
  assert.equal(isServerShutdown(), false);

  // 서버 종료(4001, SERVER_SHUTDOWN) 수신 시 즉시 재연결 타이머를 걸지 않고 오프라인/대기 상태로 전환한다.
  healthStatus = 502;
  sockets[0].readyState = 3;
  sockets[0].onclose({ code: 4001, reason: "SERVER_SHUTDOWN" });
  assert.equal(isServerShutdown(), true);
  assert.equal(closeEvents.length, 1);
  assert.equal(closeEvents[0].serverShutdown, true);

  await assert.rejects(
    realtimePost(session, "chrome/state", { active: true }),
    (err) => err?.code === "SERVER_SHUTDOWN" && err?.serverShutdown === true,
  );
  assert.equal(nonHealthFetchCalls, 0);

  // 시간이 지나도 4001 종료 후 자동 즉시 재연결(502 유발)을 시도하지 않는다.
  t.mock.timers.tick(60_000);
  await new Promise(setImmediate);
  assert.equal(sockets.length, 1, "4001 종료 후에는 즉시 재연결을 시도하지 않는다");

  // 서버가 아직 꺼진 상태(502)에서 수동/알람 재확인 시 헬스체크만 수행하고 WebSocket은 생성하지 않는다.
  ensureRealtime(session, { bypassCooldown: true });
  await new Promise(setImmediate);
  assert.equal(healthCalls, 2);
  assert.equal(sockets.length, 1, "헬스체크 실패 시 WebSocket 502 연결을 시도하지 않는다");
  assert.equal(isServerShutdown(), true);

  // 서버가 다시 켜지면(200 OK) 헬스체크 통과 후 정상적으로 WebSocket 재연결된다.
  healthStatus = 200;
  ensureRealtime(session, { bypassCooldown: true });
  await new Promise(setImmediate);
  assert.equal(healthCalls, 3);
  assert.equal(sockets.length, 2);
  sockets[1].open();
  assert.equal(isServerShutdown(), false);
  assert.equal(isRealtimeConnected(session), true);
  assert.equal(openEvents.at(-1)?.reconnected, true);
});
