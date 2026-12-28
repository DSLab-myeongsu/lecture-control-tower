import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { initializeBackground } from "../../src/background.js";

if (!globalThis.crypto) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto });
}

function createHarness(t, fetchImpl) {
  const session = {
    serverUrl: "http://localhost:3000",
    seatId: "online-1",
    clientId: globalThis.crypto.randomUUID(),
    runId: globalThis.crypto.randomUUID(),
    sessionToken: "test-token",
  };
  let onMessageListener;
  let onConnectListener;
  const storageValues = {
    lectureEnvironment: "development",
    "development:session": session,
  };
  const sessionValues = {};
  const rpcCalls = [];

  class FakeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => this.onopen?.());
    }
    send(text) {
      const { requestId, action, packet } = JSON.parse(text);
      rpcCalls.push({ action, body: packet.body });
      const data =
        action === "chrome/state"
          ? {
              seatNumber: 1,
              questionReplyCount: 0,
              screenShareRequestState: "active",
            }
          : { ok: true };
      queueMicrotask(() =>
        this.onmessage?.({
          data: JSON.stringify({
            event: "rpc:result",
            requestId,
            status: 200,
            data,
          }),
        }),
      );
    }
    close() {
      this.readyState = 3;
    }
  }

  t.mock.method(globalThis, "fetch", fetchImpl);
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  t.after(() => {
    globalThis.WebSocket = originalWebSocket;
  });

  const originalChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      id: "ext-test",
      getURL: (path) => `chrome-extension://ext-test/${path}`,
      onMessage: {
        addListener(fn) {
          onMessageListener = fn;
        },
      },
      onConnect: {
        addListener(fn) {
          onConnectListener = fn;
        },
      },
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
    },
    storage: {
      local: {
        setAccessLevel: async () => {},
        get: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.map((k) => [k, storageValues[k]]));
        },
        set: async (obj) => Object.assign(storageValues, obj),
        remove: async (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys])
            delete storageValues[k];
        },
      },
      session: {
        get: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.map((k) => [k, sessionValues[k]]));
        },
        set: async (obj) => Object.assign(sessionValues, obj),
        remove: async (keys) => {
          for (const k of Array.isArray(keys) ? keys : [keys])
            delete sessionValues[k];
        },
      },
    },
    alarms: {
      get: async () => ({ name: "lecture-state" }),
      create: async () => {},
      clear: async () => {},
      onAlarm: { addListener() {} },
    },
    action: { setBadgeText: async () => {} },
    permissions: {
      contains: async () => true,
      onRemoved: { addListener() {} },
    },
  };
  t.after(() => {
    globalThis.chrome = originalChrome;
  });

  initializeBackground();

  const sendMessage = (message, path = "share.html#invite-1") =>
    new Promise((resolve) => {
      onMessageListener(
        message,
        { id: "ext-test", url: `chrome-extension://ext-test/${path}` },
        resolve,
      );
    });

  const connectPort = (name = "screen-share", path = "share.html#invite-1") => {
    const messageListeners = [];
    const disconnectListeners = [];
    const port = {
      name,
      sender: { id: "ext-test", url: `chrome-extension://ext-test/${path}` },
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
      onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
    };
    onConnectListener(port);
    return {
      emitMessage: (msg) => messageListeners.forEach((fn) => fn(msg)),
      emitDisconnect: () => disconnectListeners.forEach((fn) => fn()),
    };
  };

  return { sendMessage, connectPort, rpcCalls };
}

test("slow frame upload does not block stop or state requests", async (t) => {
  let releaseFrame;
  let notifyFrameStarted;
  const waitFrameStarted = new Promise((resolve) => {
    notifyFrameStarted = resolve;
  });
  const harness = createHarness(t, async (url) => {
    if (url.endsWith("/chrome/screen-share/frame")) {
      notifyFrameStarted();
      await new Promise((resolve) => {
        releaseFrame = resolve;
      });
      return Response.json({ ok: true });
    }
    return Response.json({ ok: true });
  });

  const framePromise = harness.sendMessage({
    type: "share-control",
    action: "frame",
    shareId: "share-1",
    frame: "/9j/2Q==",
  });
  await waitFrameStarted;

  // 프레임 업로드가 진행 중이어도 stop 요청이 즉시 처리되어야 한다.
  const stopResponse = await harness.sendMessage({
    type: "share-control",
    action: "stop",
    shareId: "share-1",
  });
  assert.equal(stopResponse.ok, true);
  assert.ok(
    harness.rpcCalls.some((call) => call.action === "chrome/screen-share/stop"),
  );

  releaseFrame();
  const frameResponse = await framePromise;
  assert.equal(frameResponse.ok, true);
});

test("screen-share port disconnect dispatches stop when shareId is bound and skips when done", async (t) => {
  const harness = createHarness(t, async () => Response.json({ ok: true }));

  const activePort = harness.connectPort();
  activePort.emitMessage({
    type: "bind",
    invite: "invite-1",
    shareId: "share-42",
  });
  activePort.emitDisconnect();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(
    harness.rpcCalls.some(
      (call) =>
        call.action === "chrome/screen-share/stop" &&
        call.body.shareId === "share-42",
    ),
  );

  const countBefore = harness.rpcCalls.length;
  const finishedPort = harness.connectPort();
  finishedPort.emitMessage({
    type: "bind",
    invite: "invite-2",
    shareId: "share-99",
  });
  finishedPort.emitMessage({ type: "done" });
  finishedPort.emitDisconnect();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(harness.rpcCalls.length, countBefore);
});

test("screen-share port disconnect dispatches cancel when only invite is bound", async (t) => {
  const harness = createHarness(t, async () => Response.json({ ok: true }));

  const port = harness.connectPort();
  port.emitMessage({ type: "bind", invite: "invite-only" });
  port.emitDisconnect();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(
    harness.rpcCalls.some(
      (call) =>
        call.action === "chrome/screen-share/cancel" &&
        call.body.invite === "invite-only",
    ),
  );
});
