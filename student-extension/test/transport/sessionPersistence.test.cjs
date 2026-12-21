const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const {
  createSessionStore,
  deviceIdFor,
  recoveryRequestIdFor,
} = require("../../src/network/sessionPersistence");

function fakeSecrets() {
  const entries = new Map();
  return {
    get: async (key) => entries.get(key),
    store: async (key, value) => {
      entries.set(key, value);
    },
    delete: async (key) => {
      entries.delete(key);
    },
  };
}
const newSession = () => ({
  serverUrl: "http://127.0.0.1:3000",
  attendanceMode: "onsite",
  seatNumber: 5,
  clientId: randomUUID(),
  deviceId: deviceIdFor("machine-a"),
  connectRequestId: randomUUID(),
  accessCode: "test-common-code-2026",
  workSharingAllowed: true,
  aiAnalysisAllowed: true,
});

test("saved credentials are restorable and exclude work sharing consent and mutable workspace state", async () => {
  const secrets = fakeSecrets();
  const first = newSession();
  await createSessionStore(secrets).save(first);
  const restored = await createSessionStore(secrets).load();
  assert.equal(restored.clientId, first.clientId);
  assert.equal(restored.deviceId, first.deviceId);
  assert.equal(restored.connectRequestId, first.connectRequestId);
  assert.equal(restored.accessCode, first.accessCode);
  assert.equal("workSharingAllowed" in restored, false);
  assert.equal("aiAnalysisAllowed" in restored, false);
  await createSessionStore(secrets).clear(first.clientId);
  assert.equal(await createSessionStore(secrets).load(), null);
});

test("session storage preserves unrestricted configured codes exactly", async () => {
  const store = createSessionStore(fakeSecrets());
  for (const code of ["a", "  코드 !#  ", "long!".repeat(100)]) {
    await store.save({ ...newSession(), accessCode: code });
    assert.equal((await store.load()).accessCode, code);
  }
  await assert.rejects(
    store.save({ ...newSession(), accessCode: "" }),
    /Invalid session/,
  );
});

test("installation identifier is stable and does not expose the original machine ID", () => {
  assert.equal(deviceIdFor("machine-a"), deviceIdFor("machine-a"));
  assert.notEqual(deviceIdFor("machine-a"), deviceIdFor("machine-b"));
  assert.match(deviceIdFor("machine-a"), /^[a-f0-9-]{36}$/);
});

test("a stale client cannot erase a newer stored session", async () => {
  const store = createSessionStore(fakeSecrets());
  const first = newSession(),
    second = newSession();
  await store.save(first);
  await store.save(second);
  await store.clear(first.clientId);
  assert.equal((await store.load()).clientId, second.clientId);
});

test("a new extension host restores the saved token and requests renewed consent; explicit disconnect clears credentials", async () => {
  const source = readFileSync(
    join(__dirname, "../../src/extension.js"),
    "utf8",
  );
  const store = createSessionStore(fakeSecrets());
  const first = newSession();
  const sessionToken = "A".repeat(43);
  await store.save({
    ...first,
    seatId: "seat-5",
    runId: "first-run",
    sessionToken,
  });
  const requests = [];
  const module = { exports: {} };
  const vscode = {
    env: { machineId: "machine-a" },
    workspace: { isTrusted: true },
    window: {
      showInformationMessage: async () => "연결만 유지",
      showWarningMessage: async () => undefined,
    },
  };
  const context = {
    module,
    Buffer,
    URL,
    AbortController,
    setTimeout: () => 1,
    clearTimeout() {},
    store,
    require(name) {
      if (name === "vscode") return vscode;
      if (name === "./network/realtimeRpc")
        return require("../../src/network/realtimeRpc");
      if (name === "./network/floatingSession")
        return { findFloating: async () => null };
      if (name === "./network/realtimeTiming")
        return require("../../src/network/realtimeTiming");
      if (name === "./network/agentToolRunner")
        return require("../../src/network/agentToolRunner");
      if (name === "./network/sessionPersistence")
        return require("../../src/network/sessionPersistence");
      if (name === "./network/httpClient")
        return {
          requestJson: async (url, options) => {
            requests.push({ url, options });
            const body = url.endsWith("/health")
              ? {
                  ok: true,
                  service: "lecture-control-tower",
                  runId: "first-run",
                }
              : url.endsWith("/connect")
                ? {
                    sessionToken,
                    seatId: "seat-5",
                    seatNumber: 5,
                    runId: "first-run",
                  }
                : { ok: true };
            return { ok: true, status: 200, json: async () => body };
          },
        };
      return require(name);
    },
  };
  runInNewContext(
    source +
      '\nmodule.exports.restore = () => { sessionStore = store; installationIdentity = "machine-a"; helpStatusBar = { show(){}, hide(){} }; return restoreSavedConnection(); }; module.exports.disconnectForTest = disconnect;',
    context,
  );
  assert.equal(await module.exports.restore(), true);
  const connect = requests.find((request) => request.url.endsWith("/connect"));
  const packet = JSON.parse(connect.options.body);
  assert.notEqual(packet.id, first.connectRequestId);
  assert.match(packet.body.extensionHostId, /^[a-f0-9-]{36}$/i);
  assert.equal(packet.body.clientId, first.clientId);
  assert.equal(packet.body.deviceId, first.deviceId);
  assert.equal(packet.body.resetConsent, true);
  assert.equal(connect.options.headers.Authorization, `Bearer ${sessionToken}`);
  assert.equal(
    Buffer.from(
      connect.options.headers["X-LCT-Access-Code-Base64"],
      "base64",
    ).toString("utf8"),
    first.accessCode,
  );
  await module.exports.disconnectForTest({ preserveResume: true });
  assert.ok(requests.at(-1).url.endsWith("/suspend"));
  assert.equal((await store.load()).sessionToken, sessionToken);
  assert.equal(await module.exports.restore(), true);
  await module.exports.disconnectForTest();
  assert.ok(requests.at(-1).url.endsWith("/disconnect"));
  assert.equal(await store.load(), null);
});

test("another window cannot clear the new owner's saved credentials or overwrite a confirmed session with a pending registration", async () => {
  const store = createSessionStore(fakeSecrets());
  const oldOwner = {
    ...newSession(),
    extensionHostId: randomUUID(),
    seatId: "seat-5",
    runId: "run",
    sessionToken: "A".repeat(43),
  };
  const newOwner = {
    ...oldOwner,
    extensionHostId: randomUUID(),
    sessionToken: "B".repeat(43),
  };
  await store.save(oldOwner);
  await store.save(newOwner);
  await store.clear(oldOwner.clientId, oldOwner.extensionHostId);
  await store.save(
    { ...newSession(), extensionHostId: randomUUID() },
    { pending: true },
  );
  assert.equal((await store.load()).extensionHostId, newOwner.extensionHostId);
  assert.equal((await store.load()).sessionToken, newOwner.sessionToken);
  await store.clear(newOwner.clientId, newOwner.extensionHostId);
  assert.equal(await store.load(), null);
});

test("a second VS Code window leaves the active host's saved connection untouched", async () => {
  const source = readFileSync(
    join(__dirname, "../../src/extension.js"),
    "utf8",
  );
  const store = createSessionStore(fakeSecrets());
  const first = {
    ...newSession(),
    extensionHostId: randomUUID(),
    seatId: "seat-5",
    runId: "first-run",
    sessionToken: "A".repeat(43),
  };
  await store.save(first);
  const requests = [];
  const messages = [];
  const module = { exports: {} };
  const vscode = {
    window: {
      showInformationMessage: (message) => messages.push(message),
      showWarningMessage: () =>
        assert.fail("A host conflict must not offer destructive recovery"),
    },
  };
  runInNewContext(
    source +
      '\nmodule.exports.restore = () => { sessionStore = store; installationIdentity = "machine-a"; return restoreSavedConnection(); };',
    {
      module,
      store,
      Buffer,
      URL,
      AbortController,
      setTimeout: () => 1,
      clearTimeout() {},
      require(name) {
        if (name === "vscode") return vscode;
        if (name === "./network/realtimeRpc")
          return require("../../src/network/realtimeRpc");
        if (name === "./network/floatingSession")
          return { findFloating: async () => null };
        if (name === "./network/realtimeTiming")
          return require("../../src/network/realtimeTiming");
        if (name === "./network/agentToolRunner")
          return require("../../src/network/agentToolRunner");
        if (name === "./network/sessionPersistence")
          return require("../../src/network/sessionPersistence");
        if (name === "./network/httpClient")
          return {
            requestJson: async (url, options) => {
              requests.push({ url, options });
              return url.endsWith("/health")
                ? {
                    ok: true,
                    json: async () => ({
                      ok: true,
                      service: "lecture-control-tower",
                      runId: "first-run",
                    }),
                  }
                : {
                    ok: false,
                    status: 409,
                    json: async () => ({
                      code: "HOST_ALREADY_ACTIVE",
                      error: "다른 창이 사용 중",
                    }),
                  };
            },
          };
        return require(name);
      },
    },
  );
  assert.equal(await module.exports.restore(), true);
  assert.equal(requests.length, 2);
  assert.match(messages[0], /다른 VS Code 창/);
  assert.equal((await store.load()).extensionHostId, first.extensionHostId);
  assert.equal((await store.load()).sessionToken, first.sessionToken);
});

function extensionRecoveryHarness(
  store,
  requestJson,
  { timers = new Map(), messages = [], skipRetryDelay = false } = {},
) {
  const source = readFileSync(
    join(__dirname, "../../src/extension.js"),
    "utf8",
  );
  const module = { exports: {} };
  const vscode = {
    window: {
      showInformationMessage: async (message) => {
        messages.push(message);
        return "연결만 유지";
      },
      showWarningMessage: async (message) => {
        messages.push(message);
        return undefined;
      },
    },
    workspace: { isTrusted: true },
  };
  const context = {
    module,
    store,
    Buffer,
    URL,
    AbortController,
    setTimeout(callback, delay) {
      const timer = Symbol();
      timers.set(timer, { callback, delay });
      return timer;
    },
    clearTimeout(timer) {
      timers.delete(timer);
    },
    require(name) {
      if (name === "vscode") return vscode;
      if (name === "./network/realtimeRpc")
        return require("../../src/network/realtimeRpc");
      if (name === "./network/floatingSession")
        return { findFloating: async () => null };
      if (name === "./network/realtimeTiming")
        return require("../../src/network/realtimeTiming");
      if (name === "./network/agentToolRunner")
        return require("../../src/network/agentToolRunner");
      if (name === "./network/sessionPersistence")
        return require("../../src/network/sessionPersistence");
      if (name === "./network/httpClient") return { requestJson };
      if (name === "node:timers/promises" && skipRetryDelay)
        return { setTimeout: async () => {} };
      return require(name);
    },
  };
  runInNewContext(
    source +
      '\nmodule.exports.restore = () => { sessionStore = store; installationIdentity = "machine-a"; helpStatusBar = { show(){}, hide(){} }; return restoreSavedConnection(); }; module.exports.disconnectForTest = disconnect;',
    context,
  );
  return module.exports;
}
const jsonReply = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

test("failed explicit disconnect retains token and retries release instead of reconnecting on the next launch", async () => {
  const store = createSessionStore(fakeSecrets());
  const initial = {
    ...newSession(),
    extensionHostId: randomUUID(),
    seatId: "seat-5",
    runId: "first-run",
    sessionToken: "A".repeat(43),
    layoutGeneration: randomUUID(),
  };
  await store.save(initial);
  const first = extensionRecoveryHarness(store, async (url, options) => {
    if (url.endsWith("/health"))
      return jsonReply({
        ok: true,
        service: "lecture-control-tower",
        runId: "first-run",
      });
    if (url.endsWith("/connect")) return jsonReply(initial);
    throw Object.assign(Error("Connection lost"), { code: "ECONNRESET" });
  });
  assert.equal(await first.restore(), true);
  await first.disconnectForTest();
  const pendingRelease = await store.load();
  assert.equal(pendingRelease.releasePending, true);
  assert.equal(pendingRelease.sessionToken, initial.sessionToken);
  const requests = [];
  const next = extensionRecoveryHarness(store, async (url, options) => {
    requests.push({ url, options });
    return jsonReply({ ok: true });
  });
  // 새 호스트에서도 저장된 이전 호스트의 인증 정보로 반납 요청부터 실행한다.
  assert.equal(await next.restore(), false);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /\/disconnect$/);
  assert.equal(
    requests[0].options.headers["X-LCT-Host-Id"],
    pendingRelease.extensionHostId,
  );
  assert.equal(
    requests[0].options.headers.Authorization,
    `Bearer ${initial.sessionToken}`,
  );
  assert.equal(await store.load(), null);
});

test("a host conflict retries automatically and attaches once the old host expires", async () => {
  const store = createSessionStore(fakeSecrets());
  const initial = {
    ...newSession(),
    extensionHostId: randomUUID(),
    seatId: "seat-5",
    runId: "first-run",
    sessionToken: "A".repeat(43),
  };
  await store.save(initial);
  let registrations = 0;
  const timers = new Map();
  const extension = extensionRecoveryHarness(
    store,
    async (url) => {
      if (url.endsWith("/health"))
        return jsonReply({
          ok: true,
          service: "lecture-control-tower",
          runId: "first-run",
        });
      registrations++;
      return registrations === 1
        ? jsonReply(
            { code: "HOST_ALREADY_ACTIVE", error: "다른 창이 사용 중" },
            409,
          )
        : jsonReply({ ...initial, sessionToken: "B".repeat(43) });
    },
    { timers },
  );
  assert.equal(await extension.restore(), true);
  assert.equal((await store.load()).sessionToken, initial.sessionToken);
  const retry = [...timers.values()].find((timer) => timer.delay === 3000);
  assert.ok(retry);
  await retry.callback();
  assert.equal(registrations, 2);
  assert.equal((await store.load()).sessionToken, "B".repeat(43));
});

test("legacy records derive a stable distinct recovery request ID without modifying credentials", async () => {
  const record = {
    ...newSession(),
    seatId: "seat-5",
    runId: "run",
    sessionToken: "A".repeat(43),
  };
  const recoveryId = recoveryRequestIdFor(record);
  assert.match(recoveryId, /^[a-f0-9-]{36}$/i);
  assert.notEqual(recoveryId, record.connectRequestId);
  assert.equal(recoveryRequestIdFor({ ...record }), recoveryId);
  assert.notEqual(
    recoveryRequestIdFor({ ...record, sessionToken: "B".repeat(43) }),
    recoveryId,
  );
  assert.equal(
    recoveryRequestIdFor({ ...record, sessionToken: undefined }),
    record.connectRequestId,
  );
});

test("lost recovery responses do not consume the persisted recovery ID across extension host restarts", async () => {
  const store = createSessionStore(fakeSecrets());
  const initial = {
    ...newSession(),
    extensionHostId: randomUUID(),
    seatId: "seat-5",
    runId: "first-run",
    sessionToken: "A".repeat(43),
    nextConnectRequestId: randomUUID(),
  };
  await store.save(initial);
  const firstAttempts = [];
  const first = extensionRecoveryHarness(
    store,
    async (url, options) => {
      if (url.endsWith("/health"))
        return jsonReply({
          ok: true,
          service: "lecture-control-tower",
          runId: "first-run",
        });
      firstAttempts.push(JSON.parse(options.body).id);
      throw Object.assign(Error("등록 응답 유실"), { code: "ECONNRESET" });
    },
    { skipRetryDelay: true },
  );
  assert.equal(await first.restore(), true);
  assert.deepEqual(firstAttempts, Array(3).fill(initial.nextConnectRequestId));
  assert.equal((await store.load()).sessionToken, initial.sessionToken);
  assert.equal(
    (await store.load()).nextConnectRequestId,
    initial.nextConnectRequestId,
  );

  const nextRequests = [];
  const following = extensionRecoveryHarness(store, async (url, options) => {
    if (url.endsWith("/health"))
      return jsonReply({
        ok: true,
        service: "lecture-control-tower",
        runId: "first-run",
      });
    nextRequests.push(JSON.parse(options.body));
    assert.equal(
      options.headers.Authorization,
      `Bearer ${initial.sessionToken}`,
    );
    return jsonReply({
      seatId: initial.seatId,
      seatNumber: initial.seatNumber,
      runId: initial.runId,
      sessionToken: "B".repeat(43),
    });
  });
  assert.equal(await following.restore(), true);
  assert.equal(nextRequests[0].id, initial.nextConnectRequestId);
  const confirmed = await store.load();
  assert.equal(confirmed.sessionToken, "B".repeat(43));
  assert.equal(confirmed.connectRequestId, initial.nextConnectRequestId);
  assert.notEqual(confirmed.nextConnectRequestId, initial.nextConnectRequestId);
});

// 실제 서버까지 연결하여, 인수 요청 응답의 반복 유실 및 확장 호스트 재시작을 검증한다.
test("integration: lost takeover response recovers the real server session and explicit release rejects a delayed registration", async (t) => {
  const { createLectureServer } = await import("../../../server/src/app.js");
  const { once } = require("node:events");
  const accessCode = "  한글 !@#  " + "x".repeat(300);
  const server = createLectureServer({
    studentAccessCode: accessCode,
    sessionTimeoutMs: 100,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const serverUrl = `http://127.0.0.1:${server.address().port}`;
  const initial = {
    ...newSession(),
    serverUrl,
    accessCode,
    extensionHostId: randomUUID(),
  };
  const originalRequestBody = {
    seatNumber: initial.seatNumber,
    attendanceMode: initial.attendanceMode,
    clientId: initial.clientId,
    deviceId: initial.deviceId,
    extensionHostId: initial.extensionHostId,
  };
  const connectPayload = JSON.stringify({
    id: initial.connectRequestId,
    clientId: initial.clientId,
    body: originalRequestBody,
  });
  const originalRegistration = await fetch(`${serverUrl}/api/student/connect`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-LCT-Access-Code-Base64": Buffer.from(accessCode, "utf8").toString(
        "base64",
      ),
    },
    body: connectPayload,
  });
  assert.equal(originalRegistration.status, 200);
  const registered = await originalRegistration.json();
  const store = createSessionStore(fakeSecrets());
  await store.save({
    ...initial,
    seatId: registered.seatId,
    runId: registered.runId,
    lectureId: registered.lectureId,
    layoutGeneration: registered.layoutGeneration,
    sessionToken: registered.sessionToken,
    nextConnectRequestId: randomUUID(),
  });
  const suspend = await fetch(`${serverUrl}/api/student/suspend`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${registered.sessionToken}`,
      "X-LCT-Seat-Id": registered.seatId,
      "X-LCT-Client-Id": initial.clientId,
      "X-LCT-Run-Id": registered.runId,
      "X-LCT-Host-Id": initial.extensionHostId,
    },
    body: JSON.stringify({
      id: randomUUID(),
      clientId: initial.clientId,
      runId: registered.runId,
      body: { seatId: registered.seatId, clientId: initial.clientId },
    }),
  });
  assert.equal(suspend.status, 200);

  let lostResponses = 0;
  const interrupted = extensionRecoveryHarness(
    store,
    async (url, options) => {
      const response = await fetch(url, options);
      if (url.endsWith("/connect")) {
        assert.equal(response.status, 200);
        await response.json();
        lostResponses++;
        throw Object.assign(Error("실제 서버가 처리한 응답을 전달하지 않음"), {
          code: "ECONNRESET",
        });
      }
      return response;
    },
    { skipRetryDelay: true },
  );
  assert.equal(await interrupted.restore(), true);
  assert.equal(lostResponses, 3);
  assert.equal((await store.load()).sessionToken, registered.sessionToken);

  const timers = new Map();
  const restarted = extensionRecoveryHarness(
    store,
    (url, options) => fetch(url, options),
    { timers },
  );
  assert.equal(await restarted.restore(), true);
  const retry = [...timers.values()].find((timer) => timer.delay === 3000);
  assert.ok(
    retry,
    "이전 호스트가 아직 활성 상태라면 자동 복구를 예약해야 한다.",
  );
  await new Promise((resolve) => setTimeout(resolve, 1200));
  await retry.callback();
  const recovered = await store.load();
  assert.notEqual(recovered.sessionToken, registered.sessionToken);
  assert.equal(recovered.seatId, registered.seatId);

  await restarted.disconnectForTest();
  assert.equal(await store.load(), null);
  const delayedRegistration = await fetch(`${serverUrl}/api/student/connect`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-LCT-Access-Code-Base64": Buffer.from(accessCode, "utf8").toString(
        "base64",
      ),
    },
    body: connectPayload,
  });
  assert.equal(delayedRegistration.status, 409);
  assert.equal((await delayedRegistration.json()).code, "REGISTRATION_RETIRED");
});

test("a changed server run clears saved credentials without sending a connect request", async () => {
  const store = createSessionStore(fakeSecrets());
  await store.save({
    ...newSession(),
    seatId: "seat-5",
    runId: "first-run",
    sessionToken: "A".repeat(43),
  });
  const requests = [];
  const extension = extensionRecoveryHarness(store, async (url) => {
    requests.push(url);
    return jsonReply({
      ok: true,
      service: "lecture-control-tower",
      runId: "second-run",
    });
  });
  assert.equal(await extension.restore(), false);
  assert.equal(await store.load(), null);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /\/health$/);
});
