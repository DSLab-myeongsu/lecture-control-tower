import test from "node:test";
import assert from "node:assert/strict";
import { initializeBackground } from "../../src/background.js";

for (const seatId of ["online-1", "seat-1"]) {
  test(`capture draft survives popup reopening and server acknowledgement: ${seatId}`, async (t) => {
    const session = {
      serverUrl: "https://dslab-teaching-assistant.com",
      seatId,
      clientId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      sessionToken: "test",
    };
    const image = "data:image/jpeg;base64,/9j/2Q==";
    const values = {};
    let listener;
    const popupUrl = "chrome-extension://test/popup.html";
    const sender = { id: "test", url: popupUrl, tab: { id: 2, windowId: 1 } };
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (String(url).endsWith("/api/health")) return Response.json({ ok: true });
      if (url === session.serverUrl + "/api/student/questions/list") {
        return Response.json({ questions: [] });
      }
      assert.equal(url, session.serverUrl + "/api/student/questions/send");
      const { body } = JSON.parse(init.body);
      assert.equal(body.image, image);
      assert.equal(body.text, "화면 캡처");
      assert.equal(body.kind, "question");
      return Response.json(
        failSend ? { error: "temporary" } : { question: { id: "1" } },
        { status: failSend ? 503 : 200 },
      );
    });
    let failSend = true;
    class FakeSocket {
      static OPEN = 1;
      constructor() {
        this.readyState = 1;
        queueMicrotask(() => this.onopen());
      }
      send(text) {
        const { requestId, action } = JSON.parse(text);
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
        sendMessage: async () => true,
        captureVisibleTab: async () => image,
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
    assert.equal((await dispatch({ type: "capture" })).result.image, image);
    assert.equal(
      (await dispatch({ type: "read-capture" })).result.image,
      image,
    );
    assert.equal(
      (await dispatch({ type: "read-capture" })).result.image,
      image,
    );
    const question = { type: "question", kind: "question", text: "", image };
    assert.equal((await dispatch(question)).ok, false);
    assert.equal(values.capture, image);
    const requestId = values.pendingQuestion.id;
    failSend = false;
    assert.equal((await dispatch(question)).ok, true);
    assert.equal(values.capture, undefined);
    assert.equal(values.pendingQuestion, undefined);
    assert.ok(requestId);
  });
}
