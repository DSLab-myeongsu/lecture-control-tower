const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { createRequire } = require("node:module");
const { runInNewContext } = require("node:vm");
const { randomUUID } = require("node:crypto");

const extensionPath = resolve(__dirname, "../../src/extension.js");
const extensionRequire = createRequire(extensionPath);
const extensionSource = readFileSync(extensionPath, "utf8");
const SERVER = "https://lecture-one.trycloudflare.com";
const TICKET = "A".repeat(43);
const TOKEN = "B".repeat(43);

function createHarness({
  development = false,
  confirmation = "연결",
  developmentIdentity,
  pairing = {},
  trusted = false,
  secrets,
} = {}) {
  const requests = [];
  const errors = [];
  const messages = [];
  const commands = new Map();
  const confirmations = [];
  const timers = new Map();
  const statusBar = { show() {}, hide() {} };
  let handleUri;
  let timerId = 0;
  const vscode = {
    ExtensionMode: { Production: 1, Development: 2 },
    StatusBarAlignment: { Left: 1 },
    window: {
      createStatusBarItem: () => statusBar,
      registerUriHandler: (handler) => {
        handleUri = handler.handleUri;
        return {};
      },
      showInformationMessage: (message) => messages.push(message),
      showErrorMessage: (message) => errors.push(message),
      showWarningMessage: (message, options) => {
        messages.push(message);
        if (options?.modal) {
          confirmations.push(options.detail);
          return confirmation;
        }
      },
      showQuickPick: () => assert.fail("좌석 선택은 Chrome에서만 수행"),
      showInputBox: () => assert.fail("접속 코드 입력은 Chrome에서만 수행"),
    },
    workspace: {
      isTrusted: trusted,
      workspaceFolders: [],
      getConfiguration: () => ({
        get: () => undefined,
      }),
    },
    commands: {
      registerCommand: (name, callback) => {
        commands.set(name, callback);
        return {};
      },
    },
  };
  const module = { exports: {} };
  runInNewContext(extensionSource, {
    module,
    URL,
    Buffer,
    AbortController,
    AbortSignal,
    process: {
      ...process,
      env: developmentIdentity
        ? { LCT_DEV_CONNECTION: JSON.stringify(developmentIdentity) }
        : {},
    },
    setTimeout: (callback) => {
      timers.set(++timerId, callback);
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id),
    require(name) {
      if (name === "vscode") return vscode;
      if (name === "ws") return undefined;
      if (name === "./network/httpClient")
        return {
          requestJson: async (url, options) => {
            requests.push({
              url,
              headers: options.headers,
              packet: JSON.parse(options.body),
            });
            const data = (url.endsWith("/editor/pair") || url.endsWith("/editor/resume"))
              ? {
                  workSharingAllowed: true,
                  sessionToken: TOKEN,
                  seatNumber: 3,
                  ...pairing,
                }
              : { ok: true, seatNumber: 3 };
            return { ok: true, status: 200, json: async () => data };
          },
        };
      return extensionRequire(name);
    },
  });
  module.exports.activate({
    extensionMode: development ? 2 : 1,
    subscriptions: [],
    secrets,
  });
  return {
    requests,
    confirmations,
    errors,
    messages,
    commands,
    statusBar,
    timers,
    pair: (changes = {}, encoded = true) => {
      const query = JSON.stringify({
        serverUrl: SERVER,
        clientId: randomUUID(),
        runId: `2026-12-22T10-00-00-000Z_${randomUUID()}`,
        seatId: "online-3",
        ticket: TICKET,
        ...changes,
      });
      return handleUri({
        path: "/connect",
        query: encoded ? encodeURIComponent(query) : query,
      });
    },
    deactivate: module.exports.deactivate,
  };
}

test("activation and Connect command wait for Chrome without registering a seat", async () => {
  const harness = createHarness();
  assert.match(harness.statusBar.text, /Chrome 연결 대기/);
  await harness.commands.get("lectureControl.connect")();
  assert.match(harness.messages[0], /Chrome/);
  assert.deepEqual(harness.requests, []);
  for (const command of ["requestHelp", "cancelHelp", "askQuestion"])
    assert.equal(harness.commands.has("lectureControl." + command), false);
  await harness.deactivate();
});

test("a valid Chrome ticket is exchanged for an editor token; disconnect only suspends the editor", async () => {
  const harness = createHarness();
  await harness.pair();
  assert.equal(harness.errors.length, 0);
  assert.match(harness.statusBar.text, /온라인 3번/);
  assert.equal(harness.requests[0].url, SERVER + "/api/student/editor/pair");
  assert.equal(harness.requests[0].headers.Authorization, "Bearer " + TICKET);
  assert.equal(harness.requests[0].packet.body.seatId, "online-3");
  await harness.commands.get("lectureControl.disconnect")();
  assert.equal(harness.requests[1].url, SERVER + "/api/student/suspend");
  assert.equal(harness.requests[1].headers.Authorization, "Bearer " + TOKEN);
  assert.equal(harness.requests.length, 2);
  assert.match(harness.statusBar.text, /미접속/);
  await harness.deactivate();
});

test("a decoded URI is accepted and a second pairing does not replace the active editor", async () => {
  const harness = createHarness();
  await harness.pair({}, false);
  await harness.pair();
  assert.equal(harness.requests.length, 1);
  assert.match(harness.messages.at(-1), /기존 연결/);
  await harness.deactivate();
});

test("foreign server URL and malformed pairing identities never send network requests", async () => {
  const harness = createHarness();
  for (const changes of [
    { serverUrl: "https://other.example" },
    { serverUrl: "http://lecture-one.trycloudflare.com" },
    { serverUrl: "https://lecture-one.trycloudflare.com.evil.test" },
    { serverUrl: "https://lecture-one.trycloudflare.com:443" },
    { serverUrl: "https://user@lecture-one.trycloudflare.com" },
    { serverUrl: "https://lecture-one.trycloudflare.com/path" },
    { serverUrl: "https://lecture-one.trycloudflare.com\n" },
    { serverUrl: "http://localhost:3000" },
    { clientId: [randomUUID()] },
    { ticket: [TICKET] },
    { ticket: "invalid" },
    { runId: "../bad" },
    { seatId: "online-0" },
    { clientId: "invalid" },
  ])
    await harness.pair(changes);
  assert.equal(harness.errors.length, 14);
  assert.deepEqual(harness.confirmations, []);
  assert.deepEqual(harness.requests, []);
  await harness.deactivate();
});

test("missing consent or invalid editor token does not create an active connection", async () => {
  for (const pairing of [
    { workSharingAllowed: false },
    { sessionToken: "invalid" },
  ]) {
    const harness = createHarness({ pairing });
    await harness.pair();
    assert.equal(harness.errors.length, 1);
    assert.match(harness.statusBar.text, /미접속/);
    await harness.deactivate();
    assert.equal(harness.requests.length, 1);
  }
});

test("development uses fixed local address and rejects external addresses", async () => {
  const development = createHarness({ development: true });
  await development.pair({ serverUrl: SERVER });
  await development.pair({ serverUrl: "http://127.0.0.1:3000" });
  await development.pair({ serverUrl: "http://localhost:3000" });
  assert.equal(development.errors.length, 2);
  assert.equal(
    development.requests[0].url,
    "http://localhost:3000/api/student/editor/pair",
  );
  await development.deactivate();
});

test("new tunnel addresses connect without settings or reinstalling the extension", async () => {
  const harness = createHarness();
  await harness.pair();
  await harness.commands.get("lectureControl.disconnect")();
  const nextServer = "https://lecture-two.trycloudflare.com";
  await harness.pair({ serverUrl: nextServer });
  assert.equal(
    harness.requests[2].url,
    nextServer + "/api/student/editor/pair",
  );
  assert.match(harness.confirmations[1], /lecture-two\.trycloudflare\.com/);
  await harness.deactivate();
});

test("declining server confirmation sends neither ticket nor workspace data", async () => {
  const harness = createHarness({ confirmation: "취소" });
  await harness.pair();
  assert.match(harness.confirmations[0], /lecture-one\.trycloudflare\.com/);
  assert.deepEqual(harness.requests, []);
  await harness.deactivate();
});

test("integrated development launch uses the supplied local connection identity once", async () => {
  const developmentIdentity = {
    serverUrl: "http://localhost:3000",
    clientId: randomUUID(),
    runId: randomUUID(),
    seatId: "online-3",
    ticket: TICKET,
  };
  const harness = createHarness({ development: true, developmentIdentity });
  await new Promise(setImmediate);
  assert.equal(
    harness.requests[0].url,
    developmentIdentity.serverUrl + "/api/student/editor/pair",
  );
  assert.deepEqual(harness.confirmations, []);
  await harness.deactivate();
  const production = createHarness({ developmentIdentity });
  await new Promise(setImmediate);
  assert.deepEqual(production.requests, []);
  await production.deactivate();
});

test("Ctrl+F5 uses the normal extension entrypoint without a fixed workspace", () => {
  const manifest = extensionRequire("../package.json");
  const launch = extensionRequire("../.vscode/launch.json");
  assert.ok(manifest.activationEvents.includes("onUri"));
  assert.equal(manifest.main, "./src/extension.js");
  assert.equal(launch.configurations.length, 1);
  assert.equal(launch.configurations[0].preLaunchTask, undefined);
  assert.deepEqual(launch.configurations[0].args, [
    "--extensionDevelopmentPath=${workspaceFolder}",
  ]);
});

test("workspace host restart restores the editor token and explicit disconnect removes it", async () => {
  const values = new Map();
  const secrets = {
    get: async (key) => values.get(key),
    store: async (key, value) => values.set(key, value),
    delete: async (key) => values.delete(key),
  };
  const original = createHarness({ secrets });
  await new Promise(setImmediate);
  await original.pair();
  await original.deactivate();
  assert.equal(original.requests.length, 1);
  const restored = createHarness({ secrets });
  await new Promise(setImmediate);
  assert.equal(restored.requests[0].url, SERVER + "/api/student/editor/resume");
  assert.equal(restored.requests[0].headers.Authorization, "Bearer " + TOKEN);
  assert.notEqual(restored.requests[0].headers["X-LCT-Host-Id"], original.requests[0].headers["X-LCT-Host-Id"]);
  await restored.commands.get("lectureControl.disconnect")();
  assert.equal(values.size, 0);
  await restored.deactivate();
});

test("normal VS Code window restores a previously approved local development session", async () => {
  const values = new Map();
  const secrets = {
    get: async (key) => values.get(key),
    store: async (key, value) => values.set(key, value),
    delete: async (key) => values.delete(key),
  };
  const development = createHarness({ development: true, secrets });
  await new Promise(setImmediate);
  await development.pair({ serverUrl: "http://localhost:3000" });
  await development.deactivate();
  const normalWindow = createHarness({ secrets });
  await new Promise(setImmediate);
  assert.equal(normalWindow.requests[0].url, "http://localhost:3000/api/student/editor/resume");
  assert.equal(normalWindow.confirmations.length, 0);
  await normalWindow.deactivate();
});


test("development host restart prefers the saved editor token over the inherited one-time ticket", async () => {
  const values = new Map();
  const secrets = {
    get: async (key) => values.get(key),
    store: async (key, value) => values.set(key, value),
    delete: async (key) => values.delete(key),
  };
  const developmentIdentity = {
    serverUrl: "http://localhost:3000",
    clientId: randomUUID(),
    runId: randomUUID(),
    seatId: "online-3",
    ticket: TICKET,
  };
  const original = createHarness({ development: true, developmentIdentity, secrets });
  await new Promise(setImmediate);
  await original.deactivate();
  const reopened = createHarness({ development: true, developmentIdentity, secrets });
  await new Promise(setImmediate);
  assert.equal(reopened.requests.length, 1);
  assert.equal(reopened.requests[0].url, developmentIdentity.serverUrl + "/api/student/editor/resume");
  assert.equal(reopened.requests[0].headers.Authorization, "Bearer " + TOKEN);
  await reopened.deactivate();
});
