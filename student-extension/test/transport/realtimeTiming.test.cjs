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
        if (name === "vscode") return {};
        if (name === "ws") return FakeSocket;
        if (name.startsWith("./network/"))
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
