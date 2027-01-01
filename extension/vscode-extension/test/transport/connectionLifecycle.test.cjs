const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync, mkdtempSync, rmSync } = require("node:fs");
const { resolve, join } = require("node:path");
const { tmpdir } = require("node:os");
const { createRequire } = require("node:module");
const { runInNewContext } = require("node:vm");
const { randomUUID } = require("node:crypto");

const extensionPath = resolve(__dirname, "../../src/extension.js");
const extensionRequire = createRequire(extensionPath);
const extensionSource = readFileSync(extensionPath, "utf8");
const { processIdentity } = extensionRequire("./network/processIdentity");

// 실제 OS 프로세스 조회 실패와 무관하게 창 등록 및 서버 터미널 제외를 검증한다.
const simulatedTerminalPid = process.pid + 1;
const simulatedProcessTable = new Map([
  [
    process.pid,
    { pid: process.pid, ppid: 0, startedAt: "100", birth: "test:100" },
  ],
  [
    simulatedTerminalPid,
    { pid: simulatedTerminalPid, ppid: 0, startedAt: "200", birth: "test:200" },
  ],
]);
const simulatedTerminal = processIdentity(
  simulatedProcessTable.get(simulatedTerminalPid),
);

let isolatedHome;
beforeEach(() => {
  isolatedHome = mkdtempSync(join(tmpdir(), "lct-connection-lifecycle-"));
});
afterEach(() => {
  rmSync(isolatedHome, { recursive: true, force: true });
});
const SERVER = "https://dslab-teaching-assistant.com";
const TICKET = "A".repeat(43);
const TOKEN = "B".repeat(43);

function createHarness({
  development = false,
  confirmation = "연결",
  pairing = {},
  trusted = false,
  secrets,
  folders = [require("node:os").tmpdir()],
  handoff,
  workspaceOverrides,
  terminalFolders = [],
  serverTerminal = false,
  responseFor,
  openFolder,
  environmentVariableCollection,
  powerShellPlatform = process.platform,
} = {}) {
  const requests = [];
  const errors = [];
  const messages = [];
  const commands = new Map();
  const executedCommands = [];
  const confirmations = [];
  const timers = new Map();
  const timerDelays = new Map();
  const statusBar = { show() {}, hide() {} };
  const workspaceFolderListeners = new Set();
  let handleUri;
  let timerId = 0;
  let simulatedNow = Date.now();
  class SimulatedDate extends Date {
    static now() {
      return simulatedNow;
    }
  }
  const vscode = {
    Uri: { file: (fsPath) => ({ scheme: "file", fsPath }) },
    ExtensionMode: { Production: 1, Development: 2 },
    StatusBarAlignment: { Left: 1 },
    window: {
      terminals: [
        ...terminalFolders.map((fsPath) => ({
          shellIntegration: { cwd: { scheme: "file", fsPath } },
        })),
        ...(serverTerminal
          ? [{ processId: Promise.resolve(simulatedTerminalPid) }]
          : []),
      ],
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
      workspaceFolders: folders.map((fsPath) => ({
        uri: { scheme: "file", fsPath },
      })),
      onDidChangeWorkspaceFolders: (listener) => {
        workspaceFolderListeners.add(listener);
        return { dispose: () => workspaceFolderListeners.delete(listener) };
      },
      getConfiguration: () => ({
        get: () => undefined,
      }),
    },
    commands: {
      executeCommand: (name, uri, options) => {
        executedCommands.push(name);
        if (name === "workbench.action.focusWindow") return;
        assert.equal(name, "vscode.openFolder");
        return openFolder?.(uri, options);
      },
      registerCommand: (name, callback) => {
        commands.set(name, callback);
        return {};
      },
    },
  };
  const module = { exports: {} };
  runInNewContext(extensionSource, {
    module,
    Math: Object.assign(Object.create(Math), { random: () => 0 }),
    Date: SimulatedDate,
    URL,
    Buffer,
    AbortController,
    AbortSignal,
    process: {
      ...process,
      env: {},
    },
    setTimeout: (callback, delay) => {
      timers.set(++timerId, callback);
      timerDelays.set(timerId, delay);
      return timerId;
    },
    clearTimeout: (id) => {
      timers.delete(id);
      timerDelays.delete(id);
    },
    require(name) {
      if (name === "vscode") return vscode;
      if (name === "./capture/powerShellIntegration") {
        const actual = extensionRequire(name);
        return {
          ...actual,
          createPowerShellIntegration: (options) =>
            actual.createPowerShellIntegration({
              ...options,
              platform: powerShellPlatform,
            }),
        };
      }
      if (name === "ws") return undefined;
      if (name === "./network/processIdentity")
        return {
          ...extensionRequire(name),
          refreshProcessTable: async () => simulatedProcessTable,
        };
      if (name === "./network/developmentWorkspace") {
        const actual = extensionRequire(name);
        return {
          ...actual,
          // 실제 사용자 홈의 서버 마커 및 연동 티켓을 사용하지 않는다.
          readLocalServerRuntime: (_home, options) =>
            actual.readLocalServerRuntime(isolatedHome, options),
          readLocalServerRuntimeMarker: () =>
            actual.readLocalServerRuntimeMarker(isolatedHome),
          readLocalServerProjectRoot: () =>
            actual.readLocalServerProjectRoot(isolatedHome),
          registerWindow: (hostId, folders, options) =>
            actual.registerWindow(hostId, folders, {
              ...options,
              home: isolatedHome,
            }),
          unregisterWindow: (hostId) =>
            actual.unregisterWindow(hostId, isolatedHome),
          listEligibleWindows: (options) =>
            actual.listEligibleWindows({ ...options, home: isolatedHome }),
          writeDevelopmentLaunch: (root, identity) =>
            actual.writeDevelopmentLaunch(root, identity, isolatedHome),
          takeDevelopmentLaunch: (folders) =>
            actual.takeDevelopmentLaunch(folders, isolatedHome),
          writeTargetedLaunch: (hostId, identity, options) =>
            actual.writeTargetedLaunch(hostId, identity, {
              ...options,
              home: isolatedHome,
            }),
          takeTargetedLaunch: (hostId) =>
            actual.takeTargetedLaunch(hostId, isolatedHome),
          writeWindowLaunch: (identity, options) =>
            actual.writeWindowLaunch(identity, {
              ...options,
              home: isolatedHome,
            }),
          takeWindowLaunch: (folders, _home, now, root) =>
            actual.takeWindowLaunch(folders, isolatedHome, now, root),
          openNewVscodeWindow: async () =>
            assert.fail("실제 VS Code 창을 실행하지 않아야 함"),
          ...(handoff ? { takeDevelopmentLaunch: () => handoff } : {}),
          ...(workspaceOverrides ?? {}),
        };
      }
      if (name === "./network/httpClient")
        return {
          requestJson: async (url, options) => {
            requests.push({
              url,
              headers: options.headers,
              packet: JSON.parse(options.body),
            });
            const response = responseFor?.(url, options);
            if (response) return response;
            const data =
              url.endsWith("/editor/pair") || url.endsWith("/editor/resume")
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
    environmentVariableCollection,
  });
  return {
    requests,
    confirmations,
    errors,
    messages,
    commands,
    executedCommands,
    statusBar,
    timers,
    advanceClock: (milliseconds) => {
      simulatedNow += milliseconds;
    },
    runTimers: async (delay) => {
      for (const [id, callback] of [...timers]) {
        if (timerDelays.get(id) !== delay) continue;
        timers.delete(id);
        timerDelays.delete(id);
        await callback();
      }
      await new Promise(setImmediate);
    },
    setServerTerminal: (present) => {
      vscode.window.terminals = present
        ? [{ processId: Promise.resolve(simulatedTerminalPid) }]
        : [];
    },
    setTrusted: (trusted) => {
      vscode.workspace.isTrusted = trusted;
    },
    setFolders: (nextFolders) => {
      vscode.workspace.workspaceFolders = nextFolders.map((fsPath) => ({
        uri: { scheme: "file", fsPath },
      }));
      for (const listener of [...workspaceFolderListeners]) listener();
    },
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
  assert.deepEqual(harness.executedCommands, []);
  for (const command of ["requestHelp", "cancelHelp", "askQuestion"])
    assert.equal(harness.commands.has("lectureControl." + command), false);
  await harness.deactivate();
});

test("a valid Chrome ticket is exchanged for an editor token; disconnect only suspends the editor", async () => {
  const harness = createHarness();
  await harness.pair();
  assert.equal(harness.errors.length, 0);
  assert.match(harness.statusBar.text, /온라인 0003번/);
  assert.deepEqual(harness.confirmations, []);
  assert.deepEqual(harness.executedCommands, ["workbench.action.focusWindow"]);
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

test("a duplicate URI does not reuse a consumed ticket", async () => {
  const harness = createHarness();
  const identity = { clientId: randomUUID(), runId: randomUUID() };
  await harness.pair(identity, false);
  await harness.pair(identity);
  assert.equal(harness.requests.length, 1);
  await harness.deactivate();
});

test("foreign server URL and malformed pairing identities never send network requests", async () => {
  const harness = createHarness();
  for (const changes of [
    { serverUrl: "https://other.example" },
    { serverUrl: "https://old.trycloudflare.com" },
    { serverUrl: "http://dslab-teaching-assistant.com" },
    { serverUrl: "https://dslab-teaching-assistant.com.evil.test" },
    { serverUrl: "https://dslab-teaching-assistant.com:443" },
    { serverUrl: "https://user@dslab-teaching-assistant.com" },
    { serverUrl: "https://dslab-teaching-assistant.com/path" },
    { serverUrl: "https://dslab-teaching-assistant.com\n" },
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

test("installed extension and debug host accept the fixed local and production addresses", async () => {
  for (const development of [false, true]) {
    for (const serverUrl of [SERVER, "http://127.0.0.1:3000"]) {
      const harness = createHarness({ development });
      await harness.pair({ serverUrl });
      assert.equal(harness.errors.length, 0);
      assert.equal(
        harness.requests[0].url,
        serverUrl + "/api/student/editor/pair",
      );
      if (serverUrl === SERVER) assert.deepEqual(harness.confirmations, []);
      else assert.match(harness.confirmations[0], /좌석/);
      await harness.deactivate();
    }
  }
});

test("new run takes over an existing window after confirmation without suspending a stale session", async () => {
  const harness = createHarness();
  const previousRun = randomUUID();
  const newRun = randomUUID();
  await harness.pair({ runId: previousRun });
  await harness.pair({ runId: newRun });
  assert.equal(harness.requests.length, 2);
  assert.ok(harness.requests.every(({ url }) => url.endsWith("/editor/pair")));
  assert.equal(harness.requests[1].packet.runId, newRun);
  assert.match(harness.messages.at(-1), /기존 VS Code 연동/);
  await harness.deactivate();
});

test("incoming URI waits for automatic restore when VS Code opens cold", async () => {
  let releaseRestore;
  const secrets = {
    get: () =>
      new Promise((resolve) => {
        releaseRestore = resolve;
      }),
    store: async () => {},
  };
  const harness = createHarness({ secrets });
  const pairing = harness.pair();
  assert.equal(harness.requests.length, 0);
  await new Promise(setImmediate);
  releaseRestore(undefined);
  await pairing;
  assert.equal(harness.requests.length, 1);
  assert.equal(harness.errors.length, 0);
  await harness.deactivate();
});

test("fixed production origin reconnects across lecture runs without reinstalling", async () => {
  const harness = createHarness();
  const firstRun = randomUUID();
  const nextRun = randomUUID();
  await harness.pair({ runId: firstRun });
  await harness.commands.get("lectureControl.disconnect")();
  await harness.pair({ runId: nextRun });
  assert.equal(harness.requests[2].url, SERVER + "/api/student/editor/pair");
  assert.equal(harness.requests[0].packet.runId, firstRun);
  assert.equal(harness.requests[2].packet.runId, nextRun);
  assert.deepEqual(harness.confirmations, []);
  await harness.deactivate();
});

test("declining a change to another active seat sends no new ticket or workspace data", async () => {
  const harness = createHarness({ confirmation: "취소" });
  await harness.pair();
  await harness.pair({ seatId: "online-4", ticket: "C".repeat(43) });
  assert.match(harness.confirmations[0], /좌석: online-4/);
  assert.equal(harness.requests.length, 1);
  assert.match(harness.statusBar.text, /온라인 0003번/);
  await harness.deactivate();
});

test("same student reconnects after a server run change without a confirmation", async () => {
  const harness = createHarness({ confirmation: "취소" });
  const clientId = randomUUID();
  await harness.pair({ clientId, runId: randomUUID() });
  await harness.pair({ clientId, runId: randomUUID(), ticket: "C".repeat(43) });
  assert.deepEqual(harness.confirmations, []);
  assert.equal(harness.requests.length, 2);
  assert.ok(harness.requests.every(({ url }) => url.endsWith("/editor/pair")));
  await harness.deactivate();
});

test("an expired or rejected ticket cannot activate a direct production connection", async () => {
  const harness = createHarness({
    responseFor: (url) =>
      url.endsWith("/editor/pair")
        ? {
            ok: false,
            status: 403,
            json: async () => ({
              error: "연동 코드가 만료되었거나 이미 사용되었습니다.",
            }),
          }
        : undefined,
  });
  await harness.pair();
  assert.deepEqual(harness.confirmations, []);
  assert.equal(harness.requests.length, 1);
  assert.equal(harness.errors.length, 1);
  assert.match(harness.statusBar.text, /미접속/);
  await harness.deactivate();
});

test("Ctrl+F5 compiles and uses the unified extension source without a fixed workspace", () => {
  const manifest = extensionRequire("../package.json");
  const launch = extensionRequire("../.vscode/launch.json");
  assert.ok(manifest.activationEvents.includes("onUri"));
  assert.equal(manifest.main, "./dist/extension/extension.js");
  assert.equal(launch.configurations.length, 1);
  assert.equal(launch.configurations[0].preLaunchTask, "LCT: 개발 확장 컴파일");
  assert.deepEqual(launch.configurations[0].args, [
    "--extensionDevelopmentPath=${workspaceFolder}/dist/development",
  ]);
  assert.deepEqual(launch.configurations[0].outFiles, [
    "${workspaceFolder}/dist/development/extension/**/*.js",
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
  assert.equal(original.requests.length, 2);
  assert.equal(original.requests[1].url, SERVER + "/api/student/suspend");
  assert.equal(original.requests[1].packet.body.preserveSession, true);
  const restored = createHarness({ secrets });
  await new Promise(setImmediate);
  assert.equal(restored.requests[0].url, SERVER + "/api/student/editor/resume");
  assert.equal(restored.requests[0].headers.Authorization, "Bearer " + TOKEN);
  assert.notEqual(
    restored.requests[0].headers["X-LCT-Host-Id"],
    original.requests[0].headers["X-LCT-Host-Id"],
  );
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
  await development.pair({ serverUrl: "http://127.0.0.1:3000" });
  await development.deactivate();
  const normalWindow = createHarness({ secrets });
  await new Promise(setImmediate);
  assert.equal(
    normalWindow.requests[0].url,
    "http://127.0.0.1:3000/api/student/editor/resume",
  );
  assert.equal(normalWindow.confirmations.length, 0);
  await normalWindow.deactivate();
});

test("the same installed extension changes servers only after Chrome approval and saves the new origin", async () => {
  const values = new Map();
  const secrets = {
    get: async (key) => values.get(key),
    store: async (key, value) => values.set(key, value),
    delete: async (key) => values.delete(key),
  };
  const harness = createHarness({ secrets });
  await harness.pair();
  await harness.pair({
    serverUrl: "http://127.0.0.1:3000",
    ticket: "C".repeat(43),
  });
  assert.equal(harness.confirmations.length, 1);
  assert.deepEqual(
    harness.requests.map(({ url }) => url),
    [
      SERVER + "/api/student/editor/pair",
      "http://127.0.0.1:3000/api/student/editor/pair",
      SERVER + "/api/student/suspend",
    ],
  );
  assert.equal(
    harness.requests[1].headers.Authorization,
    "Bearer " + "C".repeat(43),
  );
  assert.equal(
    JSON.parse([...values.values()][0]).serverUrl,
    "http://127.0.0.1:3000",
  );
  await harness.deactivate();
});

test("additional consent can re-pair the same seat with a new ticket in the current window", async () => {
  const harness = createHarness();
  const identity = { clientId: randomUUID(), runId: randomUUID() };
  await harness.pair(identity);
  await harness.pair({ ...identity, ticket: "C".repeat(43) });
  assert.deepEqual(harness.confirmations, []);
  assert.equal(harness.requests.length, 2);
  assert.ok(harness.requests.every(({ url }) => url.endsWith("/editor/pair")));
  assert.equal(
    harness.requests[1].headers.Authorization,
    "Bearer " + "C".repeat(43),
  );
  await harness.deactivate();
});

test("development handoff pairs automatically only in the practice folder and restores into newly opened folders", async () => {
  const projectRoot = resolve(__dirname, "../../../..");
  const practice = resolve(projectRoot, "test-workspace");
  const values = new Map();
  const secrets = {
    get: async (key) => values.get(key),
    store: async (key, value) => values.set(key, value),
    delete: async (key) => values.delete(key),
  };
  const identity = {
    serverUrl: "http://127.0.0.1:3000",
    seatId: "online-3",
    clientId: randomUUID(),
    runId: randomUUID(),
    ticket: TICKET,
  };
  const firstWindow = createHarness({
    folders: [practice],
    secrets,
    handoff: { identity, projectRoot },
  });
  await new Promise(setImmediate);
  assert.equal(
    firstWindow.requests[0].url,
    identity.serverUrl + "/api/student/editor/pair",
  );
  assert.equal(firstWindow.confirmations.length, 0);
  assert.equal(JSON.parse([...values.values()][0]).projectRoot, projectRoot);
  const serverWindow = createHarness({
    folders: [projectRoot],
    secrets,
    serverTerminal: true,
    workspaceOverrides: {
      readLocalServerRuntime: () => ({
        projectRoot,
        runId: identity.runId,
        developmentMode: true,
        ancestors: [simulatedTerminal],
      }),
    },
  });
  await new Promise(setImmediate);
  assert.deepEqual(serverWindow.requests, []);
  await serverWindow.pair(identity);
  assert.deepEqual(serverWindow.requests, []);
  await serverWindow.deactivate();
  assert.equal(values.size, 1);
  await firstWindow.deactivate();
  assert.equal(firstWindow.requests.at(-1).packet.body.preserveSession, true);
  // Open Folder 및 종료 후 새 창은 새로운 확장 호스트에서 같은 토큰을 복원한다.
  const newWindow = createHarness({ folders: [], secrets });
  await new Promise(setImmediate);
  assert.equal(
    newWindow.requests[0].url,
    identity.serverUrl + "/api/student/editor/resume",
  );
  assert.equal(newWindow.requests[0].headers.Authorization, "Bearer " + TOKEN);
  await newWindow.runTimers(0);
  assert.equal(
    newWindow.requests.find((request) => request.url.endsWith("/heartbeat"))
      .packet.body.workSharingAllowed,
    false,
  );
  newWindow.setFolders([require("node:os").tmpdir()]);
  await new Promise(setImmediate);
  assert.match(newWindow.statusBar.text, /연결됨/);
  assert.equal(
    newWindow.requests.filter((request) =>
      request.url.endsWith("/editor/resume"),
    ).length,
    1,
  );
  await newWindow.deactivate();
  const reopenedWindow = createHarness({ secrets });
  await new Promise(setImmediate);
  assert.equal(
    reopenedWindow.requests[0].url,
    identity.serverUrl + "/api/student/editor/resume",
  );
  assert.notEqual(
    reopenedWindow.requests[0].headers["X-LCT-Host-Id"],
    newWindow.requests[0].headers["X-LCT-Host-Id"],
  );
  await reopenedWindow.commands.get("lectureControl.disconnect")();
  assert.equal(values.size, 0);
  await reopenedWindow.deactivate();
});

test("production URI on server VS Code window opens a new window and auto-connects when no other window is open", async (t) => {
  const { mkdtempSync, rmSync } = require("node:fs");
  const { join } = require("node:path");
  const { tmpdir } = require("node:os");
  const actual = extensionRequire("./network/developmentWorkspace");
  const home = mkdtempSync(join(tmpdir(), "lct-prod-new-win-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const projectRoot = resolve(__dirname, "../../../..");
  const folderA = mkdtempSync(join(tmpdir(), "lct-prod-folder-a-"));
  const folderB = mkdtempSync(join(tmpdir(), "lct-prod-folder-b-"));
  t.after(() => {
    rmSync(folderA, { recursive: true, force: true });
    rmSync(folderB, { recursive: true, force: true });
  });
  const runId = `2026-12-27T08-00-00-000Z_${randomUUID()}`;
  const values = new Map();
  const secrets = {
    get: async (key) => values.get(key),
    store: async (key, value) => values.set(key, value),
    delete: async (key) => values.delete(key),
  };
  const spawned = [];
  const overrides = {
    readLocalServerRuntime: () => ({
      pid: process.pid,
      projectRoot,
      runId,
      developmentMode: false,
      ancestors: [simulatedTerminal],
    }),
    registerWindow: (hostId, folders, options) =>
      actual.registerWindow(hostId, folders, { ...options, home }),
    unregisterWindow: (hostId) => actual.unregisterWindow(hostId, home),
    listEligibleWindows: (opts) =>
      actual.listEligibleWindows({ ...opts, home }),
    writeTargetedLaunch: (hostId, identity, opts) =>
      actual.writeTargetedLaunch(hostId, identity, { ...opts, home }),
    takeTargetedLaunch: (hostId) => actual.takeTargetedLaunch(hostId, home),
    writeWindowLaunch: (identity, opts) =>
      actual.writeWindowLaunch(identity, { ...opts, home }),
    takeWindowLaunch: (folders, _home, now, root) =>
      actual.takeWindowLaunch(folders, home, now, root),
    openNewVscodeWindow: async (options) => {
      spawned.push(options);
    },
  };
  const serverWindow = createHarness({
    folders: [projectRoot],
    serverTerminal: true,
    secrets,
    workspaceOverrides: overrides,
  });
  await new Promise(setImmediate);
  await serverWindow.pair({ runId });
  // 서버 실행 창은 연동 대상에서 제외되며, 운영 환경에서는 test-workspace를 자동으로 열지 않는다.
  assert.deepEqual(serverWindow.requests, []);
  assert.equal(serverWindow.errors.length, 0);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].workspace, undefined);

  // 새로 열린 빈 VS Code 창은 확인 모달 없이 자동 연동된다.
  const newWindow = createHarness({
    folders: [],
    secrets,
    workspaceOverrides: overrides,
  });
  await new Promise(setImmediate);
  assert.equal(newWindow.requests.length, 1);
  assert.equal(newWindow.requests[0].url, SERVER + "/api/student/editor/pair");
  assert.equal(newWindow.confirmations.length, 0);

  // 보호된 폴더에서도 연결은 유지하고 실습 자료 수집만 제한한다.
  newWindow.setFolders([projectRoot]);
  await new Promise(setImmediate);
  assert.equal(newWindow.requests.length, 1);
  newWindow.setFolders([folderA]);
  await new Promise(setImmediate);
  assert.equal(newWindow.requests.length, 1);

  // 기존 창을 닫고 새 폴더(folderB)를 열어도 자동으로 재연동된다.
  await newWindow.deactivate();
  const reopened = createHarness({
    folders: [folderB],
    secrets,
    workspaceOverrides: overrides,
  });
  await new Promise(setImmediate);
  assert.equal(reopened.requests[0].url, SERVER + "/api/student/editor/resume");
  assert.equal(reopened.confirmations.length, 0);
  await reopened.deactivate();
  await serverWindow.deactivate();
});

test("production URI on server VS Code window delegates to an already open eligible window without opening a new window", async (t) => {
  const { mkdtempSync, rmSync } = require("node:fs");
  const { join } = require("node:path");
  const { tmpdir } = require("node:os");
  const actual = extensionRequire("./network/developmentWorkspace");
  const home = mkdtempSync(join(tmpdir(), "lct-prod-existing-win-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const projectRoot = resolve(__dirname, "../../../..");
  const practiceDir = mkdtempSync(join(tmpdir(), "lct-user-practice-"));
  t.after(() => rmSync(practiceDir, { recursive: true, force: true }));
  const runId = `2026-12-27T08-00-00-000Z_${randomUUID()}`;
  const spawned = [];
  const overrides = {
    readLocalServerRuntime: () => ({
      pid: process.pid,
      projectRoot,
      runId,
      developmentMode: false,
      ancestors: [simulatedTerminal],
    }),
    registerWindow: (hostId, folders, options) =>
      actual.registerWindow(hostId, folders, { ...options, home }),
    unregisterWindow: (hostId) => actual.unregisterWindow(hostId, home),
    listEligibleWindows: (opts) =>
      actual.listEligibleWindows({ ...opts, home }),
    writeTargetedLaunch: (hostId, identity, opts) =>
      actual.writeTargetedLaunch(hostId, identity, { ...opts, home }),
    takeTargetedLaunch: (hostId) => actual.takeTargetedLaunch(hostId, home),
    writeWindowLaunch: (identity, opts) =>
      actual.writeWindowLaunch(identity, { ...opts, home }),
    takeWindowLaunch: (folders, _home, now, root) =>
      actual.takeWindowLaunch(folders, home, now, root),
    openNewVscodeWindow: async (options) => {
      spawned.push(options);
    },
  };
  const existingWindow = createHarness({
    folders: [projectRoot],
    workspaceOverrides: overrides,
  });
  const serverWindow = createHarness({
    folders: [projectRoot],
    serverTerminal: true,
    workspaceOverrides: overrides,
  });
  await new Promise(setImmediate);
  await serverWindow.pair({ runId });
  assert.deepEqual(serverWindow.requests, []);
  assert.equal(spawned.length, 0);

  // 이미 열린 연동 가능 창의 폴링 타이머가 handoff 티켓을 자동 소비한다.
  for (const callback of [...existingWindow.timers.values()]) {
    await callback();
  }
  assert.equal(existingWindow.requests.length, 1);
  assert.equal(
    existingWindow.requests[0].url,
    SERVER + "/api/student/editor/pair",
  );
  assert.equal(existingWindow.confirmations.length, 0);
  assert.deepEqual(existingWindow.executedCommands, [
    "workbench.action.focusWindow",
  ]);
  assert.deepEqual(serverWindow.executedCommands, []);
  await existingWindow.deactivate();
  await serverWindow.deactivate();
});

test("external terminal npm run start auto-connects eligible window and auto-resumes across close and Open Folder", async (t) => {
  const { mkdtempSync, rmSync } = require("node:fs");
  const { join } = require("node:path");
  const { tmpdir } = require("node:os");
  const actual = extensionRequire("./network/developmentWorkspace");
  const home = mkdtempSync(join(tmpdir(), "lct-prod-ext-term-"));
  const folderA = mkdtempSync(join(tmpdir(), "lct-folder-a-"));
  const folderB = mkdtempSync(join(tmpdir(), "lct-folder-b-"));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(folderA, { recursive: true, force: true });
    rmSync(folderB, { recursive: true, force: true });
  });
  const projectRoot = resolve(__dirname, "../../../..");
  const runId = `2026-12-27T08-00-00-000Z_${randomUUID()}`;
  const values = new Map();
  const secrets = {
    get: async (key) => values.get(key),
    store: async (key, value) => values.set(key, value),
    delete: async (key) => values.delete(key),
  };
  const overrides = {
    readLocalServerRuntime: () => ({
      pid: process.pid,
      projectRoot,
      runId,
      developmentMode: false,
    }),
    registerWindow: (hostId, folders, options) =>
      actual.registerWindow(hostId, folders, { ...options, home }),
    unregisterWindow: (hostId) => actual.unregisterWindow(hostId, home),
    listEligibleWindows: (opts) =>
      actual.listEligibleWindows({ ...opts, home }),
    writeTargetedLaunch: (hostId, identity, opts) =>
      actual.writeTargetedLaunch(hostId, identity, { ...opts, home }),
    takeTargetedLaunch: (hostId) => actual.takeTargetedLaunch(hostId, home),
    writeWindowLaunch: (identity, opts) =>
      actual.writeWindowLaunch(identity, { ...opts, home }),
    takeWindowLaunch: (folders, _home, now, root) =>
      actual.takeWindowLaunch(folders, home, now, root),
  };

  // 외부 터미널에서 npm run start 실행 후 새 VS Code 창으로 자동 연동
  const firstWindow = createHarness({
    folders: [projectRoot],
    secrets,
    workspaceOverrides: overrides,
  });
  await new Promise(setImmediate);
  await firstWindow.pair({ runId });
  assert.equal(
    firstWindow.requests[0].url,
    SERVER + "/api/student/editor/pair",
  );
  assert.equal(firstWindow.confirmations.length, 0);

  // 연동된 창 종료 시 preserveSession으로 suspend 전송
  await firstWindow.deactivate();
  assert.equal(
    firstWindow.requests.at(-1).url,
    SERVER + "/api/student/suspend",
  );
  assert.equal(firstWindow.requests.at(-1).packet.body.preserveSession, true);

  // 종료 후 빈 새 VS Code 창을 열어도 자동 재연동
  const emptyReopened = createHarness({
    folders: [],
    secrets,
    workspaceOverrides: overrides,
  });
  await new Promise(setImmediate);
  assert.equal(
    emptyReopened.requests[0].url,
    SERVER + "/api/student/editor/resume",
  );
  assert.equal(emptyReopened.confirmations.length, 0);
  await emptyReopened.deactivate();

  // Open Folder로 다른 폴더(folderB)를 열어도 해당 작업 공간으로 자동 재연동
  const switchedFolder = createHarness({
    folders: [folderB],
    secrets,
    workspaceOverrides: overrides,
  });
  await new Promise(setImmediate);
  assert.equal(
    switchedFolder.requests[0].url,
    SERVER + "/api/student/editor/resume",
  );
  assert.equal(switchedFolder.confirmations.length, 0);
  await switchedFolder.deactivate();
});

function createWindowRegistryFixture(t) {
  const { mkdtempSync, rmSync } = require("node:fs");
  const { join } = require("node:path");
  const { tmpdir } = require("node:os");
  const actual = extensionRequire("./network/developmentWorkspace");
  const home = mkdtempSync(join(tmpdir(), "lct-window-regression-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const projectRoot = resolve(__dirname, "../../../..");
  const runId = randomUUID();
  const spawned = [];
  let runtime = null;
  const overrides = {
    readLocalServerRuntime: () => runtime,
    registerWindow: (hostId, folders, options) =>
      actual.registerWindow(hostId, folders, { ...options, home }),
    unregisterWindow: (hostId) => actual.unregisterWindow(hostId, home),
    listEligibleWindows: (opts) =>
      actual.listEligibleWindows({ ...opts, home }),
    writeTargetedLaunch: (hostId, identity, opts) =>
      actual.writeTargetedLaunch(hostId, identity, { ...opts, home }),
    takeTargetedLaunch: (hostId) => actual.takeTargetedLaunch(hostId, home),
    writeDevelopmentLaunch: (root, identity) =>
      actual.writeDevelopmentLaunch(root, identity, home),
    takeDevelopmentLaunch: (folders) =>
      actual.takeDevelopmentLaunch(folders, home),
    writeWindowLaunch: (identity, opts) =>
      actual.writeWindowLaunch(identity, { ...opts, home }),
    takeWindowLaunch: (folders, _home, now, root) =>
      actual.takeWindowLaunch(folders, home, now, root),
    openNewVscodeWindow: async (options) => {
      spawned.push(options);
    },
  };
  return {
    home,
    projectRoot,
    runId,
    spawned,
    overrides,
    startServer: ({ developmentMode = false } = {}) => {
      runtime = {
        pid: process.pid,
        projectRoot,
        runId,
        developmentMode,
        ancestors: [simulatedTerminal],
      };
    },
  };
}

test("production reuses a window opened before npm run start without waiting for registry refresh", async (t) => {
  const fixture = createWindowRegistryFixture(t);
  const alreadyOpen = createHarness({
    folders: [fixture.home],
    workspaceOverrides: fixture.overrides,
  });
  const serverWindow = createHarness({
    folders: [fixture.projectRoot],
    serverTerminal: true,
    workspaceOverrides: fixture.overrides,
  });
  t.after(async () => {
    await alreadyOpen.deactivate();
    await serverWindow.deactivate();
  });
  await new Promise(setImmediate);
  fixture.startServer();
  await serverWindow.pair({ runId: fixture.runId });
  assert.equal(fixture.spawned.length, 0);
  await alreadyOpen.runTimers(750);
  assert.equal(
    alreadyOpen.requests[0].url,
    SERVER + "/api/student/editor/pair",
  );
  assert.equal(alreadyOpen.confirmations.length, 0);
  assert.deepEqual(serverWindow.requests, []);
});

test("production request falls back to an empty window if the targeted existing window closes before claiming", async (t) => {
  const fixture = createWindowRegistryFixture(t);
  fixture.startServer();
  const target = createHarness({
    folders: [fixture.home],
    workspaceOverrides: fixture.overrides,
  });
  const serverWindow = createHarness({
    folders: [fixture.projectRoot],
    serverTerminal: true,
    workspaceOverrides: fixture.overrides,
  });
  t.after(async () => {
    await serverWindow.deactivate();
  });
  await serverWindow.pair({ runId: fixture.runId });
  assert.equal(fixture.spawned.length, 0);
  await target.deactivate();
  await serverWindow.runTimers(6000);
  assert.equal(fixture.spawned.length, 1);
  const newWindow = createHarness({
    folders: [],
    workspaceOverrides: fixture.overrides,
  });
  t.after(async () => {
    await newWindow.deactivate();
  });
  await new Promise(setImmediate);
  assert.equal(newWindow.requests[0].url, SERVER + "/api/student/editor/pair");
  assert.deepEqual(serverWindow.requests, []);
});

test("a server integrated terminal in an empty window is excluded", async (t) => {
  const fixture = createWindowRegistryFixture(t);
  fixture.startServer();
  const serverWindow = createHarness({
    folders: [],
    terminalFolders: [fixture.projectRoot],
    serverTerminal: true,
    workspaceOverrides: fixture.overrides,
  });
  t.after(async () => {
    await serverWindow.deactivate();
  });
  await serverWindow.pair({ runId: fixture.runId });
  assert.deepEqual(serverWindow.requests, []);
  assert.equal(fixture.spawned.length, 1);
  const newWindow = createHarness({
    folders: [],
    workspaceOverrides: fixture.overrides,
  });
  t.after(async () => {
    await newWindow.deactivate();
  });
  await new Promise(setImmediate);
  assert.equal(newWindow.requests[0].url, SERVER + "/api/student/editor/pair");
});

test("remote production connects directly even in the project folder without duplicate confirmation", async (t) => {
  const fixture = createWindowRegistryFixture(t);
  const window = createHarness({
    folders: [fixture.projectRoot],
    workspaceOverrides: fixture.overrides,
  });
  t.after(() => window.deactivate());
  await window.pair({ runId: fixture.runId });
  assert.equal(fixture.spawned.length, 0);
  assert.equal(window.requests[0].url, SERVER + "/api/student/editor/pair");
  assert.equal(window.confirmations.length, 0);
});

test("restored terminal in a new extension host excludes only that window", async (t) => {
  const fixture = createWindowRegistryFixture(t);
  fixture.startServer();
  const serverWindow = createHarness({
    folders: [fixture.home],
    serverTerminal: true,
    workspaceOverrides: fixture.overrides,
  });
  await new Promise(setImmediate);
  await serverWindow.deactivate();
  const restored = createHarness({
    folders: [fixture.home],
    serverTerminal: true,
    workspaceOverrides: fixture.overrides,
  });
  const sameFolder = createHarness({
    folders: [fixture.home],
    workspaceOverrides: fixture.overrides,
  });
  t.after(async () => {
    await restored.deactivate();
    await sameFolder.deactivate();
  });
  await new Promise(setImmediate);
  await restored.pair({ runId: fixture.runId });
  await sameFolder.runTimers(750);
  assert.deepEqual(restored.requests, []);
  assert.equal(sameFolder.requests[0].url, SERVER + "/api/student/editor/pair");
});

test("terminal restored after activation causes an already linked server window to suspend", async (t) => {
  const fixture = createWindowRegistryFixture(t);
  fixture.startServer();
  const window = createHarness({
    folders: [fixture.home],
    workspaceOverrides: fixture.overrides,
  });
  t.after(() => window.deactivate());
  await window.pair({ runId: fixture.runId });
  window.setServerTerminal(true);
  await window.runTimers(750);
  assert.equal(window.requests.at(-1).url, SERVER + "/api/student/suspend");
  assert.equal(window.requests.at(-1).packet.body.preserveSession, true);
});

test("automatic production resume retries host transition and temporary network failures with the saved token", async () => {
  const values = new Map([
    [
      "lectureControl.editorSession",
      JSON.stringify({
        serverUrl: SERVER,
        seatId: "online-3",
        clientId: randomUUID(),
        runId: randomUUID(),
        ticket: TOKEN,
        hostId: randomUUID(),
      }),
    ],
  ]);
  const secrets = {
    get: async (key) => values.get(key),
    store: async (key, value) => values.set(key, value),
    delete: async (key) => values.delete(key),
  };
  let resumeAttempts = 0;
  const reopened = createHarness({
    secrets,
    folders: [],
    responseFor: (url) => {
      if (!url.endsWith("/editor/resume")) return;
      resumeAttempts++;
      if (resumeAttempts === 1)
        return {
          ok: false,
          status: 409,
          json: async () => ({ code: "HOST_ALREADY_ACTIVE" }),
        };
      if (resumeAttempts === 2)
        return {
          ok: false,
          status: 503,
          json: async () => ({ error: "Unavailable" }),
        };
    },
  });
  await new Promise(setImmediate);
  assert.match(reopened.statusBar.text, /이전 실습 창 연결 해제 대기/);
  await reopened.runTimers(1000);
  assert.match(reopened.statusBar.text, /자동 재연결 대기/);
  await reopened.runTimers(2000);
  assert.equal(resumeAttempts, 3);
  assert.match(reopened.statusBar.text, /연결됨/);
  assert.equal(reopened.confirmations.length, 0);
  assert.ok(
    reopened.requests.every(
      (request) => request.headers.Authorization === "Bearer " + TOKEN,
    ),
  );
  await reopened.deactivate();
});

test("development startup waits briefly for the previous window to finish saving its session", async (t) => {
  const fixture = createWindowRegistryFixture(t);
  fixture.startServer({ developmentMode: true });
  let value;
  const secrets = {
    get: async () => value,
    store: async (_key, next) => {
      value = next;
    },
    delete: async () => {
      value = undefined;
    },
  };
  const reopened = createHarness({
    folders: [],
    secrets,
    workspaceOverrides: fixture.overrides,
  });
  t.after(() => reopened.deactivate());
  await new Promise(setImmediate);
  assert.deepEqual(reopened.requests, []);
  value = JSON.stringify({
    serverUrl: "http://127.0.0.1:3000",
    seatId: "online-3",
    clientId: randomUUID(),
    runId: fixture.runId,
    ticket: TOKEN,
    hostId: randomUUID(),
    projectRoot: fixture.projectRoot,
  });
  await reopened.runTimers(1000);
  assert.equal(
    reopened.requests[0].url,
    "http://127.0.0.1:3000/api/student/editor/resume",
  );
  assert.match(reopened.statusBar.text, /연결됨/);
});

for (const serverUrl of [SERVER, "http://127.0.0.1:3000"]) {
  for (const resumeAuthorized of [true, false]) {
    test(`${serverUrl} heartbeat expiry checks the saved token with the server (authorized=${resumeAuthorized})`, async (t) => {
      let value;
      const secrets = {
        get: async () => value,
        store: async (_key, next) => {
          value = next;
        },
        delete: async () => {
          value = undefined;
        },
      };
      const harness = createHarness({
        secrets,
        folders: [],
        responseFor(url) {
          if (
            url.endsWith("/heartbeat") ||
            (!resumeAuthorized && url.endsWith("/editor/resume"))
          )
            return {
              ok: false,
              status: 403,
              json: async () => ({ code: "SESSION_AUTH_FAILED" }),
            };
        },
      });
      t.after(() => harness.deactivate());
      await harness.pair({ serverUrl });
      await harness.runTimers(0);
      await new Promise(setImmediate);
      assert.equal(
        harness.requests.filter(({ url }) => url.endsWith("/editor/resume"))
          .length,
        1,
      );
      assert.equal(
        harness.requests.filter(({ url }) => url.endsWith("/suspend")).length,
        0,
      );
      if (resumeAuthorized) {
        assert.match(harness.statusBar.text, /연결됨/);
        assert.equal(JSON.parse(value).ticket, TOKEN);
      } else {
        assert.equal(value, undefined);
        assert.match(harness.statusBar.text, /Chrome 연결 대기/);
      }
    });
  }
}

test("development heartbeat recovery never restores a different window's stored session", async (t) => {
  let value;
  const secrets = {
    get: async () => value,
    store: async (_key, next) => {
      value = next;
    },
    delete: async () => {
      value = undefined;
    },
  };
  const harness = createHarness({
    secrets,
    folders: [],
    responseFor(url) {
      if (url.endsWith("/heartbeat")) {
        value = JSON.stringify({ ...JSON.parse(value), hostId: randomUUID() });
        return {
          ok: false,
          status: 403,
          json: async () => ({ code: "SESSION_AUTH_FAILED" }),
        };
      }
    },
  });
  t.after(() => harness.deactivate());
  await harness.pair({ serverUrl: "http://127.0.0.1:3000" });
  await harness.runTimers(0);
  await new Promise(setImmediate);
  assert.equal(
    harness.requests.filter(({ url }) => url.endsWith("/editor/resume")).length,
    0,
  );
  assert.ok(value);
});

for (const serverUrl of [SERVER, "http://127.0.0.1:3000"]) {
  for (const invalidated of [true, false]) {
    test(`${serverUrl}: resume retries past two minutes with capped backoff (invalidated=${invalidated})`, async (t) => {
      let value = JSON.stringify({
        serverUrl,
        seatId: "online-3",
        clientId: randomUUID(),
        runId: randomUUID(),
        ticket: TOKEN,
        hostId: randomUUID(),
      });
      const secrets = {
        get: async () => value,
        store: async (_key, next) => {
          value = next;
        },
        delete: async () => {
          value = undefined;
        },
      };
      let attempts = 0;
      const reopened = createHarness({
        secrets,
        folders: [],
        responseFor(url) {
          if (!url.endsWith("/editor/resume")) return;
          attempts++;
          if (attempts <= 7)
            return {
              ok: false,
              status: 503,
              json: async () => ({ error: "Temporary outage" }),
            };
          if (invalidated)
            return {
              ok: false,
              status: 409,
              json: async () => ({ code: "SERVER_RUN_CHANGED" }),
            };
        },
      });
      t.after(() => reopened.deactivate());
      await new Promise(setImmediate);
      assert.equal(attempts, 1);
      for (const delay of [1000, 2000, 4000, 8000, 15000, 15000, 15000]) {
        reopened.advanceClock(120_000);
        await reopened.runTimers(delay);
      }
      assert.equal(attempts, 8);
      if (invalidated) {
        assert.equal(value, undefined);
        assert.match(reopened.statusBar.text, /Chrome 연결 대기/);
      } else {
        assert.equal(JSON.parse(value).ticket, TOKEN);
        assert.match(reopened.statusBar.text, /연결됨/);
      }
      await reopened.runTimers(15000);
      assert.equal(attempts, 8);
    });
  }
}

test("development targeted handoff opens test-workspace in the eligible existing window and pairs after folder reload", async (t) => {
  const fixture = createWindowRegistryFixture(t);
  fixture.startServer({ developmentMode: true });
  const practice = resolve(fixture.projectRoot, "test-workspace");
  const openedFolders = [];
  const currentWindow = createHarness({
    folders: [fixture.home],
    workspaceOverrides: fixture.overrides,
    openFolder: (uri, options) => openedFolders.push({ uri, options }),
  });
  const excludedWindow = createHarness({
    folders: [fixture.home],
    serverTerminal: true,
    workspaceOverrides: fixture.overrides,
  });
  await new Promise(setImmediate);
  const available = fixture.overrides.listEligibleWindows({
    runtime: fixture.overrides.readLocalServerRuntime(),
    processTable: simulatedProcessTable,
  });
  assert.equal(available.length, 1);
  const identity = {
    serverUrl: "http://127.0.0.1:3000",
    clientId: randomUUID(),
    runId: fixture.runId,
    seatId: "seat-1",
    ticket: TICKET,
  };
  fixture.overrides.writeTargetedLaunch(available[0].hostId, identity, {
    projectRoot: fixture.projectRoot,
    openPracticeWorkspace: true,
  });
  await currentWindow.runTimers(750);
  assert.equal(openedFolders.length, 1);
  assert.deepEqual(currentWindow.executedCommands, [
    "workbench.action.focusWindow",
    "vscode.openFolder",
  ]);
  assert.deepEqual(excludedWindow.executedCommands, []);
  assert.equal(
    openedFolders[0].uri.fsPath.toLowerCase(),
    practice.toLowerCase(),
  );
  assert.equal(openedFolders[0].options.forceReuseWindow, true);
  assert.deepEqual(currentWindow.requests, []);
  assert.deepEqual(excludedWindow.requests, []);
  assert.deepEqual(fixture.spawned, []);
  await currentWindow.deactivate();
  const practiceWindow = createHarness({
    folders: [practice],
    workspaceOverrides: fixture.overrides,
  });
  t.after(async () => {
    await practiceWindow.deactivate();
    await excludedWindow.deactivate();
  });
  await new Promise(setImmediate);
  assert.equal(
    practiceWindow.requests[0].url,
    identity.serverUrl + "/api/student/editor/pair",
  );
  assert.equal(practiceWindow.confirmations.length, 0);
});

test("an already open idle eligible window restores a session saved after its initial startup", async (t) => {
  const fixture = createWindowRegistryFixture(t);
  fixture.startServer();
  let value;
  const secrets = {
    get: async () => value,
    store: async (_key, next) => {
      value = next;
    },
    delete: async () => {
      value = undefined;
    },
  };
  const idle = createHarness({
    secrets,
    folders: [fixture.home],
    workspaceOverrides: fixture.overrides,
  });
  t.after(() => idle.deactivate());
  await new Promise(setImmediate);
  idle.advanceClock(6000);
  await idle.runTimers(1000);
  assert.deepEqual(idle.requests, []);
  value = JSON.stringify({
    serverUrl: SERVER,
    clientId: randomUUID(),
    seatId: "seat-1",
    runId: fixture.runId,
    ticket: TOKEN,
    hostId: randomUUID(),
  });
  await idle.runTimers(750);
  assert.equal(idle.requests[0].url, SERVER + "/api/student/editor/resume");
  assert.equal(idle.confirmations.length, 0);
});

test("PowerShell blanket process environment remains unchanged across connection and workspace changes", async () => {
  const environment = new Map();
  const collection = {
    persistent: true,
    replace: (key, value) => environment.set(key, value),
    delete: (key) => environment.delete(key),
  };
  const harness = createHarness({
    trusted: false,
    environmentVariableCollection: collection,
    powerShellPlatform: "win32",
  });
  assert.equal(collection.persistent, false);
  assert.equal(environment.size, 0);
  await harness.pair();
  assert.equal(environment.size, 0);
  harness.setTrusted(true);
  harness.setFolders([require("node:os").tmpdir()]);
  assert.equal(environment.has("PSExecutionPolicyPreference"), false);
  harness.setFolders([]);
  assert.equal(environment.size, 0);
  harness.setFolders([require("node:os").tmpdir()]);
  assert.equal(environment.has("PSExecutionPolicyPreference"), false);
  await harness.commands.get("lectureControl.disconnect")();
  assert.equal(environment.size, 0);
  assert.equal(
    harness.commands.has("lectureControl.openIntegratedPowerShell"),
    false,
  );
  assert.equal(harness.commands.has("lectureControl.recoverPowerShell"), false);
  assert.equal(
    require("../../package.json").contributes.commands.some(
      ({ command }) => command === "lectureControl.recoverPowerShell",
    ),
    false,
  );
  await harness.deactivate();
});
