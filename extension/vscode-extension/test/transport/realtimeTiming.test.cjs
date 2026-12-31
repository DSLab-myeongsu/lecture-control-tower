const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  heartbeatDelay,
  realtimeRetryDelay,
} = require("../../src/network/realtimeTiming");

test("adaptive heartbeat maintains the fast fallback and applies jitter", () => {
  assert.equal(
    heartbeatDelay(false, () => 0),
    2500,
  );
  assert.equal(
    heartbeatDelay(false, () => 1),
    3500,
  );
  assert.equal(
    heartbeatDelay(true, () => 0),
    9500,
  );
  assert.equal(
    heartbeatDelay(true, () => 1),
    10500,
  );
});

test("WebSocket reconnect delay grows with jitter and is capped", () => {
  assert.equal(
    realtimeRetryDelay(1, () => 0),
    2500,
  );
  assert.equal(
    realtimeRetryDelay(2, () => 1),
    10000,
  );
  assert.equal(
    realtimeRetryDelay(100, () => 1),
    30000,
  );
});

test("wake notifications coalesce during a request and socket loss restores fast heartbeat", async () => {
  const { readFileSync } = require("node:fs");
  const { join } = require("node:path");
  const { runInNewContext } = require("node:vm");
  const { EventEmitter } = require("node:events");
  let timerId = 0;
  const timers = new Map();
  let releaseHeartbeat;
  let requests = 0;
  const session = {
    serverUrl: "https://lecture.example",
    sessionToken: "token",
    seatId: "seat-1",
    clientId: "client",
    runId: "run",
    extensionHostId: "host",
    ready: true,
  };
  class FakeSocket extends EventEmitter {
    terminate() {
      this.emit("close");
    }
  }
  const module = { exports: {} };
  runInNewContext(
    readFileSync(join(__dirname, "../../src/extension.js"), "utf8") +
      `\nactiveSession = testSession;
      heartbeat = async () => { await testHeartbeat(); };
      module.exports.transport = { ensureRealtimeSocket, scheduleHeartbeat, stopRealtimeSocket };`,
    {
      module,
      URL,
      testSession: session,
      testHeartbeat: () => {
        requests++;
        return new Promise((resolve) => {
          releaseHeartbeat = resolve;
        });
      },
      require(name) {
        if (name === "./capture/powerShellIntegration")
          return require("../../src/capture/powerShellIntegration");
        if (name === "vscode") return {};
        if (name === "ws") return FakeSocket;
        if (name.startsWith("./network/") || name.startsWith("./logging/"))
          return require("../../src/" + name.slice(2));
        return require(name);
      },
      setTimeout(callback, delay) {
        const id = ++timerId;
        timers.set(id, { callback, delay });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
  );
  const { ensureRealtimeSocket, scheduleHeartbeat, stopRealtimeSocket } =
    module.exports.transport;
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  function fireHeartbeat() {
    const id = session.heartbeatTimer;
    const timer = timers.get(id);
    timers.delete(id);
    timer.callback();
  }
  scheduleHeartbeat(session);
  assert.ok(timers.get(session.heartbeatTimer).delay <= 3500);
  ensureRealtimeSocket(session);
  const socket = session.realtimeSocket;
  socket.emit(
    "message",
    Buffer.from(JSON.stringify({ event: "wake", adaptiveHeartbeat: true })),
  );
  assert.equal(timers.get(session.heartbeatTimer).delay, 0);
  fireHeartbeat();
  await tick();
  assert.equal(requests, 1);
  for (let count = 0; count < 3; count++)
    socket.emit("message", Buffer.from('{"event":"wake"}'));
  assert.equal(session.heartbeatTimer, null);
  releaseHeartbeat();
  await tick();
  assert.equal(timers.get(session.heartbeatTimer).delay, 0);
  fireHeartbeat();
  await tick();
  assert.equal(requests, 2);
  releaseHeartbeat();
  await tick();
  assert.ok(timers.get(session.heartbeatTimer).delay >= 9500);
  socket.emit("close");
  assert.equal(session.adaptiveHeartbeat, false);
  assert.ok(timers.get(session.heartbeatTimer).delay <= 1000);
  fireHeartbeat();
  await tick();
  releaseHeartbeat();
  await tick();
  assert.ok(timers.get(session.heartbeatTimer).delay <= 3500);
  stopRealtimeSocket(session);
});

test("large realtime RPC response falls back to HTTP with the original request ID", async () => {
  const { readFileSync } = require("node:fs");
  const { join } = require("node:path");
  const { runInNewContext } = require("node:vm");
  const { EventEmitter } = require("node:events");
  let realtimePacket;
  let httpPacket;
  class FakeSocket extends EventEmitter {
    readyState = 1;
    send(payload, callback) {
      const request = JSON.parse(payload);
      realtimePacket = request.packet;
      this.emit(
        "message",
        Buffer.from(
          JSON.stringify({
            event: "rpc:result",
            requestId: request.requestId,
            status: 413,
            data: { code: "REALTIME_HTTP_REQUIRED" },
          }),
        ),
      );
      callback();
    }
    terminate() {
      assert.fail("socket should remain open");
    }
  }
  const socket = new FakeSocket();
  const session = {
    serverUrl: "https://lecture.example",
    sessionToken: "token",
    seatId: "seat-1",
    clientId: "client",
    runId: "run",
    ready: true,
    realtimeSocket: socket,
    realtimeRpc: true,
  };
  const module = { exports: {} };
  runInNewContext(
    readFileSync(join(__dirname, "../../src/extension.js"), "utf8") +
      "\nmodule.exports.sendRequest = sendRequest;",
    {
      module,
      URL,
      Buffer,
      setTimeout,
      clearTimeout,
      require(name) {
        if (name === "./capture/powerShellIntegration")
          return require("../../src/capture/powerShellIntegration");
        if (name === "vscode") return {};
        if (name === "./network/httpClient") {
          return {
            requestJson: async (url, options) => {
              assert.equal(
                url,
                "https://lecture.example/api/student/heartbeat",
              );
              httpPacket = JSON.parse(options.body);
              return {
                ok: true,
                status: 200,
                json: async () => ({ ok: true }),
              };
            },
          };
        }
        if (name.startsWith("./network/") || name.startsWith("./logging/"))
          return require("../../src/" + name.slice(2));
        return require(name);
      },
    },
  );
  const result = await module.exports.sendRequest(session, "heartbeat");
  assert.equal(result.ok, true);
  assert.deepEqual(httpPacket, realtimePacket);
  assert.equal(socket.listenerCount("message"), 0);
  assert.equal(socket.listenerCount("close"), 0);
});

test("editor reconnect waits for server heartbeat confirmation before resuming uploads", async () => {
  const { readFileSync } = require("node:fs");
  const { join } = require("node:path");
  const { runInNewContext } = require("node:vm");
  const session = { ready: false, reconnecting: true, runId: "run" };
  let finishHeartbeat;
  let flushes = 0;
  const module = { exports: {} };
  runInNewContext(
    readFileSync(join(__dirname, "../../src/extension.js"), "utf8") +
      `
      activeSession = testSession;
      sendRequest = async () => testResponse();
      ensureRealtimeSocket = () => {};
      queueFlush = () => countFlush();
      applyStudentState = () => {};
      module.exports.heartbeat = heartbeat;
      `,
    {
      module,
      testSession: session,
      testResponse: () =>
        new Promise((resolve) => {
          finishHeartbeat = resolve;
        }),
      countFlush: () => {
        flushes++;
      },
      URL,
      Buffer,
      AbortController,
      setTimeout,
      clearTimeout,
      require(name) {
        if (name === "./capture/powerShellIntegration")
          return require("../../src/capture/powerShellIntegration");
        if (name === "vscode") return { workspace: { isTrusted: false } };
        if (name === "./network/helpCapture")
          return { captureHelpRequest() {} };
        if (name.startsWith("./network/") || name.startsWith("./logging/"))
          return require("../../src/" + name.slice(2));
        return require(name);
      },
    },
  );
  const heartbeat = module.exports.heartbeat(session);
  assert.equal(session.ready, false);
  assert.equal(flushes, 0);
  finishHeartbeat({ ok: true });
  await heartbeat;
  assert.equal(session.ready, true);
  assert.equal(session.reconnecting, false);
  assert.equal(flushes, 1);
});

test("heartbeat falls back to HTTP with the same request ID when realtime socket drops mid-flight", async () => {
  const { readFileSync } = require("node:fs");
  const { join } = require("node:path");
  const { runInNewContext } = require("node:vm");
  const { EventEmitter } = require("node:events");
  let realtimePacket;
  let httpPacket;
  let terminated = false;
  class FakeSocket extends EventEmitter {
    readyState = 1;
    send(payload, callback) {
      const request = JSON.parse(payload);
      realtimePacket = request.packet;
      callback();
      // 응답 전 소켓이 끊어지는 장애 상황을 재현한다.
      this.readyState = 3;
      this.emit("close");
    }
    terminate() {
      terminated = true;
    }
  }
  const socket = new FakeSocket();
  const session = {
    serverUrl: "https://lecture.example",
    sessionToken: "token",
    seatId: "seat-1",
    clientId: "client",
    runId: "run",
    ready: true,
    realtimeSocket: socket,
    realtimeRpc: true,
  };
  const module = { exports: {} };
  runInNewContext(
    readFileSync(join(__dirname, "../../src/extension.js"), "utf8") +
      "\nmodule.exports.sendRequest = sendRequest;",
    {
      module,
      URL,
      Buffer,
      setTimeout,
      clearTimeout,
      require(name) {
        if (name === "./capture/powerShellIntegration")
          return require("../../src/capture/powerShellIntegration");
        if (name === "vscode") return {};
        if (name === "./network/httpClient") {
          return {
            requestJson: async (url, options) => {
              assert.equal(
                url,
                "https://lecture.example/api/student/heartbeat",
              );
              httpPacket = JSON.parse(options.body);
              return {
                ok: true,
                status: 200,
                json: async () => ({ ok: true }),
              };
            },
          };
        }
        if (name.startsWith("./network/") || name.startsWith("./logging/"))
          return require("../../src/" + name.slice(2));
        return require(name);
      },
    },
  );
  const result = await module.exports.sendRequest(session, "heartbeat");
  assert.equal(result.ok, true);
  assert.deepEqual(httpPacket, realtimePacket);
  assert.equal(terminated, true);
  assert.equal(session.realtimeSocket, null);
  assert.equal(session.realtimeRpc, false);
  assert.equal(session.realtimeFailures, 1);
  assert.ok(session.realtimeRetryAt > Date.now());
});

test("normal server shutdown (1001) is distinguished from real socket errors", () => {
  const { readFileSync } = require("node:fs");
  const { join } = require("node:path");
  const { runInNewContext } = require("node:vm");
  const module = { exports: {} };
  runInNewContext(
    readFileSync(join(__dirname, "../../src/extension.js"), "utf8") +
      "\nmodule.exports.isServerShutdownClose = isServerShutdownClose;" +
      "\nmodule.exports.isExpectedServerShutdownError = isExpectedServerShutdownError;",
    {
      module,
      URL,
      setTimeout,
      clearTimeout,
      require(name) {
        if (name === "./capture/powerShellIntegration")
          return require("../../src/capture/powerShellIntegration");
        if (name === "vscode") return {};
        if (name.startsWith("./network/") || name.startsWith("./logging/"))
          return require("../../src/" + name.slice(2));
        return require(name);
      },
    },
  );
  assert.equal(module.exports.isServerShutdownClose(1001, "Server shutting down"), true);
  assert.equal(module.exports.isServerShutdownClose(1001, ""), true);
  assert.equal(module.exports.isServerShutdownClose(1000, "Server shutting down"), true);
  assert.equal(module.exports.isServerShutdownClose(1006, "Abnormal closure"), false);
  assert.equal(module.exports.isServerShutdownClose(1000, "normal"), false);

  const shutdownErr = Object.assign(new Error("실시간 연결 종료"), {
    code: "SERVER_SHUTDOWN",
    serverShutdown: true,
  });
  assert.equal(module.exports.isExpectedServerShutdownError({}, shutdownErr), true);
  assert.equal(
    module.exports.isExpectedServerShutdownError(
      { serverShutdown: true },
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    ),
    true,
  );
  assert.equal(
    module.exports.isExpectedServerShutdownError(
      { serverShutdown: false },
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    ),
    false,
  );
});
