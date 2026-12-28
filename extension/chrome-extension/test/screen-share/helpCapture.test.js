import test from "node:test";
import assert from "node:assert/strict";
import { initializeBackground } from "../../src/background.js";

test("help capture consent persists and captures only when accepted", async (t) => {
  const session = {
    serverUrl: "https://dslab-teaching-assistant.com",
    seatId: "seat-1",
    clientId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    sessionToken: "test",
  };
  const image = "data:image/jpeg;base64,/9j/2Q==";
  const values = {};
  let listener;
  const popupUrl = "chrome-extension://test/popup.html";
  const sender = { id: "test", url: popupUrl, tab: { id: 2, windowId: 1 } };
  const calls = [];
  let captures = 0;
  let captureFails = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === session.serverUrl + "/api/student/questions/list") {
      return Response.json({ questions: [] });
    }
    assert.equal(url, session.serverUrl + "/api/student/help-request");
    calls.push(JSON.parse(init.body).body.image);
    return Response.json({ ok: true });
  });
  class FakeSocket {
    static OPEN = 1;
    constructor() {
      this.readyState = 1;
      queueMicrotask(() => this.onopen());
    }
    send(text) {
      const { requestId, action } = JSON.parse(text);
      if (action === "help-request") calls.push(undefined);
      const data =
        action === "chrome/state"
          ? { questionReplyCount: 0, seatNumber: 1 }
          : { questions: [] };
      queueMicrotask(() =>
        this.onmessage({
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
  const previousWebSocket = globalThis.WebSocket;
  const previousChrome = globalThis.chrome;
  globalThis.WebSocket = FakeSocket;
  globalThis.chrome = {
    permissions: { contains: async () => true },
    storage: {
      local: {
        get: async (key) => (key === "session" ? { session } : {}),
        setAccessLevel: async () => {},
        set: async (update) => Object.assign(session, update.session),
      },
      session: {
        get: async (key) => ({ [key]: values[key] }),
        set: async (update) => Object.assign(values, update),
        remove: async (keys) => {
          for (const key of [keys].flat()) delete values[key];
        },
      },
    },
    tabs: {
      query: async () => [{ id: 2 }],
      captureVisibleTab: async () => {
        captures++;
        if (captureFails) throw Error("capture failed");
        return image;
      },
    },
    alarms: { get: async () => ({}), onAlarm: { addListener() {} } },
    action: { setBadgeText: async () => {} },
    runtime: {
      id: "test",
      getURL: (path) => "chrome-extension://test/" + path,
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
      onMessage: {
        addListener(handler) {
          listener = handler;
        },
      },
    },
  };
  t.after(() => {
    globalThis.WebSocket = previousWebSocket;
    globalThis.chrome = previousChrome;
  });
  initializeBackground();
  const dispatch = (message) =>
    new Promise((resolve) => {
      assert.equal(listener(message, sender, resolve), true);
    });
  assert.equal((await dispatch({ type: "help" })).ok, false);
  assert.equal(
    (await dispatch({ type: "help", captureConsent: false })).ok,
    true,
  );
  assert.equal((await dispatch({ type: "help" })).ok, false);
  assert.equal(
    (await dispatch({ type: "help", captureConsent: false })).ok,
    true,
  );
  assert.equal(captures, 0);
  assert.deepEqual(calls, [undefined, undefined]);
  // 이후 호출에서 동의한 경우 매 호출마다 새로 캡처한다.
  assert.equal(
    (await dispatch({ type: "help", captureConsent: true })).ok,
    true,
  );
  assert.equal((await dispatch({ type: "help" })).ok, true);
  assert.equal(captures, 2);
  assert.deepEqual(calls.slice(2), [image, image]);
  captureFails = true;
  const result = await dispatch({ type: "help" });
  assert.equal(result.ok, true);
  assert.match(result.result.warning, /캡처에 실패/);
  assert.equal(calls.at(-1), undefined);
});
