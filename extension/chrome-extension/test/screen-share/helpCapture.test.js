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
    if (String(url).endsWith("/api/health")) return Response.json({ ok: true });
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
      query: async () => [{ id: 2, url: "https://example.com/lab" }],
      sendMessage: async () => true,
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

test("online students have help auto-capture consent disabled while keeping other features", async (t) => {
  const session = {
    serverUrl: "https://dslab-teaching-assistant.com",
    seatId: "online-1",
    clientId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    sessionToken: "test",
    surveyPath: "/surveys/chatgpt/survey",
    surveySkipped: true,
    surveyDismissed: false,
  };
  const values = {};
  let listener;
  const popupUrl = "chrome-extension://test/popup.html";
  const sender = { id: "test", url: popupUrl, tab: { id: 2, windowId: 1 } };
  let captures = 0;
  const actions = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url === session.serverUrl + "/api/student/questions/list")
      return Response.json({ questions: [] });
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
      actions.push(action);
      const data =
        action === "chrome/state"
          ? { questionReplyCount: 0, seatNumber: 1, screenShareRequestState: "idle" }
          : { ok: true };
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
      query: async () => [{ id: 2, url: "https://example.com/lab" }],
      captureVisibleTab: async () => {
        captures++;
        return "data:image/jpeg;base64,/9j/2Q==";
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

  const next = await dispatch({
    type: "survey-next",
    consents: {
      workSharingAllowed: true,
      aiAnalysisAllowed: true,
      captureConsent: true,
    },
  });
  assert.equal(next.ok, true);
  assert.equal(next.result.online, true);
  assert.equal(next.result.helpCaptureConsent, false);
  assert.equal(next.result.editorConsent.workSharingAllowed, true);
  assert.equal(next.result.editorConsent.aiAnalysisAllowed, true);

  const saved = await dispatch({
    type: "save-consents",
    consents: { captureConsent: true },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.result.helpCaptureConsent, false);

  assert.equal((await dispatch({ type: "help", captureConsent: true })).ok, false);
  assert.equal((await dispatch({ type: "floating-help" })).ok, false);
  assert.equal(captures, 0);

  // 화면 공유 및 수업 신호 등 기존 기능은 정상 동작한다.
  assert.equal((await dispatch({ type: "signal", signal: "green" })).ok, true);
  assert.equal((await dispatch({ type: "share-screen" })).ok, true);
  assert.ok(actions.includes("chrome/signal"));
  assert.ok(actions.includes("chrome/screen-share/request"));
});
