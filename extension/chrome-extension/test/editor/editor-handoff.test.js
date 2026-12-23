import test from "node:test";
import assert from "node:assert/strict";
import { initializeBackground } from "../../src/background.js";

for (const [
  name,
  serverUrl,
  developmentLaunchToken,
  expectsLocalLaunch,
  launchStatus = 204,
] of [
  ["local build", "http://localhost:3000", "development-token", true],
  [
    "local launch failure",
    "http://localhost:3000",
    "development-token",
    true,
    503,
  ],
  [
    "local stale launch token",
    "http://localhost:3000",
    "development-token",
    true,
    403,
  ],
  ["local missing launch token", "http://localhost:3000", "", false],
  ["production build", "https://current-lecture.trycloudflare.com", "", false],
  [
    "remote session with stale local token",
    "https://current-lecture.trycloudflare.com",
    "development-token",
    false,
  ],
]) {
  test(`${name}: VS Code handoff uses scoped ticket without exposing browser token`, async (t) => {
    const session = {
      serverUrl,
      seatId: "online-1",
      clientId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      sessionToken: "browser-token",
    };
    const ticket = "A".repeat(43);
    let listener;
    let launcherUrl;
    let localIdentity;
    let editorConnected = false;
    const sessionStorage = {};
    let now = Date.now();
    const expiresAt = now + 60000;
    const popupUrl = "chrome-extension://test/popup.html";
    const previousChrome = globalThis.chrome;
    const previousWebSocket = globalThis.WebSocket;
    class FakeSocket {
      static OPEN = 1;
      constructor(url) {
        assert.equal(
          url.href,
          serverUrl.replace(/^http/, "ws") + "/api/student/companion-socket",
        );
        this.readyState = 1;
        queueMicrotask(() => this.onopen());
      }
      send(text) {
        const { requestId, action } = JSON.parse(text);
        const data =
          action === "chrome/state"
            ? {
                questionReplyCount: 0,
                seatNumber: 1,
                editorLinkAvailable: true,
                editorConnected,
              }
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
    globalThis.WebSocket = FakeSocket;
    globalThis.chrome = {
      permissions: { contains: async () => true },
      storage: {
        local: {
          get: async (key) => (key === "session" ? { session } : {}),
          setAccessLevel: async () => {},
        },
        session: {
          get: async (key) => ({ [key]: sessionStorage[key] }),
          set: async (values) => Object.assign(sessionStorage, values),
        },
      },
      tabs: {
        create: async ({ url }) => {
          launcherUrl = url;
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
      globalThis.chrome = previousChrome;
      globalThis.WebSocket = previousWebSocket;
    });
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (String(url).endsWith("/dashboard/dev-editor")) {
        assert.equal(expectsLocalLaunch, true);
        assert.equal(String(url), serverUrl + "/dashboard/dev-editor");
        assert.equal(
          options.headers.Authorization,
          "Bearer " + developmentLaunchToken,
        );
        localIdentity = JSON.parse(options.body);
        return new Response(null, { status: launchStatus });
      }
      assert.equal(
        url,
        session.serverUrl + "/api/student/chrome/editor-ticket",
      );
      assert.equal(
        options.headers.Authorization,
        "Bearer " + session.sessionToken,
      );
      assert.equal(JSON.parse(options.body).body.workSharingAllowed, true);
      return Response.json({ ticket, expiresAt });
    });
    initializeBackground({
      developmentLaunchToken,
      serverUrl,
      clock: () => now,
    });
    const dispatch = (message, sender) =>
      new Promise((resolve) => {
        assert.equal(listener(message, sender, resolve), true);
      });
    const result = await dispatch(
      { type: "editor-ticket", workSharingAllowed: true },
      { id: "test", url: popupUrl },
    );
    if (serverUrl === "http://localhost:3000" && !developmentLaunchToken) {
      assert.equal(result.ok, false);
      assert.match(result.error, /npm run dev/);
      assert.equal(launcherUrl, undefined);
      return;
    }
    if (launchStatus !== 204) {
      assert.equal(result.ok, false);
      assert.match(
        result.error,
        launchStatus === 403 ? /새로고침/ : /실행에 실패/,
      );
      assert.equal(launcherUrl, undefined);
      return;
    }
    assert.equal(result.ok, true);
    const expectedIdentity = {
      serverUrl: session.serverUrl,
      seatId: session.seatId,
      clientId: session.clientId,
      runId: session.runId,
      ticket,
    };
    if (expectsLocalLaunch) {
      assert.equal(launcherUrl, undefined);
      assert.deepEqual(localIdentity, expectedIdentity);
    } else {
      assert.equal(localIdentity, undefined);
      assert.match(
        launcherUrl,
        /^chrome-extension:\/\/test\/editor\.html#[a-f0-9-]+$/,
      );
      assert.ok(!launcherUrl.includes(ticket));
      assert.ok(!launcherUrl.includes(session.sessionToken));
      assert.equal(result.result.editorUri, undefined);
      const id = new URL(launcherUrl).hash.slice(1);
      const message = { type: "editor-launch", id };
      // URI는 전용 최상위 페이지 요청으로만 전달한다.
      assert.equal(
        listener(message, { id: "test", url: popupUrl }, () => {}),
        false,
      );
      assert.equal(
        listener(
          message,
          { id: "test", url: launcherUrl, frameId: 1 },
          () => {},
        ),
        false,
      );
      const mismatched = await dispatch(
        { type: "editor-launch", id: crypto.randomUUID() },
        { id: "test", url: launcherUrl, frameId: 0 },
      );
      assert.equal(mismatched.ok, false);
      const launch = await dispatch(message, {
        id: "test",
        url: launcherUrl,
        frameId: 0,
      });
      assert.equal(launch.ok, true);
      const { editorUri } = launch.result;
      assert.ok(
        editorUri.startsWith(
          "vscode://lecture-control-local.lecture-control-student/connect?",
        ),
      );
      assert.deepEqual(
        JSON.parse(decodeURIComponent(editorUri.split("?")[1])),
        expectedIdentity,
      );
      assert.ok(!editorUri.includes(session.sessionToken));
      assert.equal(launch.result.expiresAt, expiresAt);
      editorConnected = true;
      const alreadyPaired = await dispatch(message, {
        id: "test",
        url: launcherUrl,
        frameId: 0,
      });
      assert.equal(alreadyPaired.ok, false);
      assert.match(alreadyPaired.error, /이미 VS Code/);
      editorConnected = false;
      now = expiresAt;
      const expired = await dispatch(message, {
        id: "test",
        url: launcherUrl,
        frameId: 0,
      });
      assert.equal(expired.ok, false);
      assert.match(expired.error, /만료/);
    }
  });
}
