import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initializeBackground } from "../../src/background.js";

const editorManifest = JSON.parse(
  readFileSync(
    new URL("../../../vscode-extension/package.json", import.meta.url),
    "utf8",
  ),
);

for (const [name, serverUrl, expectsLocalLaunch, launchStatus = 204] of [
  ["local environment", "http://localhost:3000", true],
  ["local launch failure", "http://localhost:3000", true, 503],
  ["local rejected ticket", "http://localhost:3000", true, 403],
  ["production environment", "https://dslab-teaching-assistant.com", false],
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
          get: async (key) =>
            key === "lectureEnvironment"
              ? {
                  lectureEnvironment: expectsLocalLaunch
                    ? "development"
                    : "production",
                }
              : key === (expectsLocalLaunch ? "development:session" : "session")
                ? { [key]: session }
                : {},
          set: async () => {},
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
        assert.equal(options.headers.Authorization, "Bearer " + ticket);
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
    if (launchStatus !== 204) {
      assert.equal(result.ok, false);
      assert.match(
        result.error,
        launchStatus === 403 ? /티켓이 유효하지 않습니다/ : /실행에 실패/,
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
      assert.equal(launcherUrl, undefined);
      const editorUri = new URL(result.result.editorUri);
      assert.equal(editorUri.protocol, "vscode:");
      assert.equal(
        editorUri.hostname,
        `${editorManifest.publisher}.${editorManifest.name}`,
      );
      assert.equal(editorUri.pathname, "/connect");
      assert.equal(editorUri.searchParams.has("windowId"), false);
      assert.deepEqual(
        JSON.parse(editorUri.searchParams.get("identity")),
        expectedIdentity,
      );
      assert.ok(!result.result.editorUri.includes(session.sessionToken));
      assert.equal(result.result.editorExpiresAt, expiresAt);
    }
  });
}
