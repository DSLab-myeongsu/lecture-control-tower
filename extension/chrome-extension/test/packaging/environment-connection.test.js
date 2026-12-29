import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { buildChromeExtension } from "../../build.mjs";
import { post } from "../../src/protocol.js";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createLectureServer } from "../../../../server/src/app.js";
import { tunnelRequest } from "../../../../server/test-support/tunnelRequest.js";

const serverRequire = createRequire(
  new URL("../../../../server/package.json", import.meta.url),
);
const ServerWebSocket = serverRequire("ws");

function loadWorker(bundle, manifest, servers, requests) {
  const id = "a".repeat(32);
  const extensionOrigin = "chrome-extension://" + id;
  const values = {};
  const listeners = [];
  const alarms = new Map();
  const event = { addListener() {} };
  const storage = (data) => ({
    get: async (key) => ({ [key]: data[key] }),
    set: async (update) => Object.assign(data, update),
    remove: async (keys) => {
      for (const key of [keys].flat()) delete data[key];
    },
    setAccessLevel: async () => {},
  });
  const chrome = {
    storage: { local: storage(values), session: storage({}) },
    permissions: {
      contains: async ({ origins }) =>
        origins.every((origin) =>
          manifest.optional_host_permissions.includes(origin),
        ),
    },
    action: { setBadgeText: async () => {} },
    management: { getSelf: async () => ({ installType: "development" }) },
    alarms: {
      get: async (name) => alarms.get(name),
      create: async (name, options) => alarms.set(name, options),
      clear: async (name) => alarms.delete(name),
      onAlarm: event,
    },
    runtime: {
      id,
      getURL: (path) => extensionOrigin + "/" + path,
      reload: () => assert.fail("현재 빌드는 재로드하지 않아야 한다."),
      onMessage: { addListener: (listener) => listeners.push(listener) },
      onStartup: event,
      onInstalled: event,
    },
  };
  const sockets = [];
  // 실제 서버에 Chrome Origin과 WS 서브프로토콜을 전달하되 테스트용 포트만 치환한다.
  class ChromeWebSocket extends ServerWebSocket {
    constructor(url, protocols) {
      const destination = new URL(url);
      const production = destination.protocol === "wss:";
      const backendUrl = servers[production ? "production" : "development"];
      assert.equal(
        destination.host,
        production ? "dslab-teaching-assistant.com" : "127.0.0.1:3000",
      );
      requests.push({
        path: destination.pathname,
        transport: "ws",
        production,
      });
      super(
        backendUrl.replace("http:", "ws:") + new URL(url).pathname,
        protocols,
        {
          origin: extensionOrigin,
          headers: {
            Host: destination.host,
            ...(production ? { "X-Forwarded-Proto": "https" } : {}),
          },
        },
      );
      sockets.push(this);
    }
  }
  const workerContext = {
    chrome,
    WebSocket: ChromeWebSocket,
    URL,
    URLSearchParams,
    TextEncoder,
    AbortSignal,
    crypto,
    btoa,
    setTimeout,
    clearTimeout,
    fetch: async (url, options = {}) => {
      const destination = new URL(url);
      if (destination.protocol === "chrome-extension:")
        return Response.json({}, { status: 404 });
      const production = destination.protocol === "https:";
      const backendUrl = servers[production ? "production" : "development"];
      assert.equal(
        destination.origin,
        production
          ? "https://dslab-teaching-assistant.com"
          : "http://127.0.0.1:3000",
      );
      requests.push({
        path: destination.pathname,
        transport: "http",
        production,
      });
      return tunnelRequest(
        backendUrl + destination.pathname + destination.search,
        {
          ...options,
          headers: {
            ...options.headers,
            Origin: extensionOrigin,
            Host: destination.host,
            ...(production ? { "X-Forwarded-Proto": "https" } : {}),
          },
        },
      );
    },
  };
  runInNewContext(bundle, workerContext);
  return {
    values,
    sockets,
    hasEnvironmentSwitch: "lctSetEnvironment" in workerContext,
    dispatch: (message) =>
      new Promise((resolve) => {
        assert.equal(listeners.length, 1);
        assert.equal(
          listeners[0](
            message,
            {
              id,
              url: extensionOrigin + "/popup.html",
            },
            resolve,
          ),
          true,
        );
      }),
  };
}

test("independent compiled Chrome workers connect to their fixed local and simulated public HTTP/WebSocket servers", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "lct-dev-connection-"));
  t.after(() => rm(folder, { recursive: true, force: true }));

  const servers = {};
  let localEditorIdentity;
  for (const environment of ["production", "development"]) {
    const server = createLectureServer({
      developmentMode: environment === "development",
      studentAccessCode: "test-student-code",
      ...(environment === "development"
        ? {
            developmentLaunch: (identity) => {
              localEditorIdentity = identity;
            },
          }
        : {}),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    servers[environment] = `http://127.0.0.1:${server.address().port}`;
    t.after(() => {
      server.closeEventStreams();
      server.closeAllConnections();
      server.close();
    });
  }
  const requests = [];
  for (const environment of ["production", "development"]) {
    const outputDirectory = join(folder, environment);
    await buildChromeExtension({
      outputDirectory,
      development: environment === "development",
    });
    const manifest = JSON.parse(
      await readFile(join(outputDirectory, "manifest.json"), "utf8"),
    );
    const bundle = await readFile(
      join(outputDirectory, manifest.background.service_worker),
      "utf8",
    );
    const worker = loadWorker(bundle, manifest, servers, requests);
    assert.equal(worker.hasEnvironmentSwitch, false);
    t.after(() => {
      for (const socket of worker.sockets) socket.terminate();
    });
    const key = "session";
    for (const [mode, seatId] of [
      ["onsite", "seat-1"],
      ["online", "online-1"],
    ]) {
      const connected = await worker.dispatch({
        type: "connect",
        mode,
        seatNumber: 1,
        code: "test-student-code",
      });
      assert.equal(connected.ok, true, connected.error);
      assert.equal(connected.result.connected, true);
      assert.equal(worker.values[key].seatId, seatId);
      assert.equal(
        worker.values[key].serverUrl,
        environment === "production"
          ? "https://dslab-teaching-assistant.com"
          : "http://127.0.0.1:3000",
      );
      assert.ok(connected.result.state, connected.result.warning);
      assert.equal(
        (await worker.dispatch({ type: "state" })).result.connected,
        true,
      );
      const signal = await worker.dispatch({ type: "signal", signal: "green" });
      assert.equal(signal.ok, true, signal.error);
      // 실제 서버의 연동 티켓을 일반 VS Code의 URI 검증 및 편집기 토큰 발급에 사용한다.
      const editorLaunch = await worker.dispatch({
        type: "editor-ticket",
        workSharingAllowed: true,
      });
      assert.equal(editorLaunch.ok, true, editorLaunch.error);
      const identity =
        environment === "development"
          ? localEditorIdentity
          : JSON.parse(
              new URL(editorLaunch.result.editorUri).searchParams.get(
                "identity",
              ),
            );
      assert.equal(identity.serverUrl, worker.values[key].serverUrl);
      assert.equal(identity.seatId, seatId);
      assert.notEqual(identity.ticket, worker.values[key].sessionToken);
      const nativeRequest = (session, action, hostId) =>
        post(session, action, {}, randomUUID(), undefined, (url, options) => {
          const destination = new URL(url);
          assert.equal(destination.origin, identity.serverUrl);
          return tunnelRequest(servers[environment] + destination.pathname, {
            ...options,
            headers: {
              ...options.headers,
              Host: destination.host,
              "X-LCT-Host-Id": hostId,
              ...(environment === "production"
                ? { "X-Forwarded-Proto": "https" }
                : {}),
            },
          });
        });
      const editor = { ...identity, sessionToken: identity.ticket };
      const hostId = randomUUID();
      const paired = await nativeRequest(editor, "editor/pair", hostId);
      assert.equal(paired.workSharingAllowed, true);
      assert.notEqual(paired.sessionToken, identity.ticket);
      editor.sessionToken = paired.sessionToken;
      assert.equal(
        (await worker.dispatch({ type: "state" })).result.state.editorConnected,
        true,
      );
      const resumedHostId = randomUUID();
      // 개발·운영 환경 모두 기존 창 종료 전의 자동 복원이 실습 세션을 탈취하지 않는다.
      await assert.rejects(
        nativeRequest(editor, "editor/resume", resumedHostId),
        (error) => error.code === "HOST_ALREADY_ACTIVE",
      );
      const release = await post(
        editor,
        "suspend",
        { preserveSession: true },
        randomUUID(),
        undefined,
        (url, options) => {
          const destination = new URL(url);
          return tunnelRequest(servers[environment] + destination.pathname, {
            ...options,
            headers: {
              ...options.headers,
              Host: destination.host,
              "X-LCT-Host-Id": hostId,
              ...(environment === "production"
                ? { "X-Forwarded-Proto": "https" }
                : {}),
            },
          });
        },
      );
      assert.equal(release.ok, true);
      // 유효한 저장 토큰이 있는 동안만 플로팅의 재연결 상태를 표시한다.
      let waiting;
      for (let attempt = 0; attempt < 40; attempt++) {
        waiting = await worker.dispatch({ type: "state" });
        if (waiting.result.state?.editorReconnectPending) break;
        await delay(25);
      }
      assert.equal(waiting.result.state.editorReconnectPending, true);
      if (mode === "onsite") {
        const resumed = await nativeRequest(
          editor,
          "editor/resume",
          resumedHostId,
        );
        assert.equal(resumed.sessionToken, editor.sessionToken);
        assert.equal(
          (await nativeRequest(editor, "heartbeat", resumedHostId)).ok,
          true,
        );
      }
      const revoked = await worker.dispatch({ type: "editor-revoke" });
      assert.equal(revoked.ok, true, revoked.error);
      assert.equal(revoked.result.state.editorReconnectPending, false);
      assert.equal(revoked.result.editorConsent.workSharingAllowed, false);
      await assert.rejects(
        nativeRequest(editor, "editor/resume", resumedHostId),
        (error) => error.code === "SESSION_AUTH_FAILED",
      );
      const disconnected = await worker.dispatch({ type: "disconnect" });
      assert.equal(disconnected.ok, true, disconnected.error);
      assert.equal(disconnected.result.connected, false);
      assert.equal(worker.values[key], undefined);
      await assert.rejects(nativeRequest(editor, "heartbeat", resumedHostId));
    }
  }
  assert.equal(
    requests.filter(({ path }) => path === "/api/student/connect").length,
    4,
  );
  assert.ok(
    requests.some(
      ({ transport, production }) => transport === "ws" && production,
    ),
  );
  assert.ok(
    requests.some(
      ({ transport, production }) => transport === "ws" && !production,
    ),
  );
  assert.ok(
    !requests.some(
      ({ path, transport }) =>
        path === "/api/student/chrome/state" && transport === "http",
    ),
    "상태 조회는 실제 WebSocket RPC를 사용해야 한다.",
  );

  // 로컬 접속 수정으로 운영 도메인 터널의 개발 서버 접근이 허용되면 안 된다.
  const rejected = await tunnelRequest(
    servers.development + "/api/student/connect",
    {
      method: "POST",
      headers: {
        Host: "dslab-teaching-assistant.com",
        "X-Forwarded-Proto": "https",
        Origin: "chrome-extension://" + "a".repeat(32),
      },
    },
  );
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).code, "LOCAL_DEVELOPMENT_ONLY");
});
