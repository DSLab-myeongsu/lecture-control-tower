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
} = {}) {
  const requests = [];
  const errors = [];
  const messages = [];
  const commands = new Map();
  const confirmations = [];
  const timers = new Map();
  const statusBar = { show() {}, hide() {} };
  const workspaceFolderListeners = new Set();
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
      env: {},
    },
    setTimeout: (callback) => {
      timers.set(++timerId, callback);
      return timerId;
    },
    clearTimeout: (id) => timers.delete(id),
    require(name) {
      if (name === "vscode") return vscode;
      if (name === "ws") return undefined;
      if (
        name === "./network/developmentWorkspace" &&
        (handoff || workspaceOverrides)
      ) {
        const actual = extensionRequire(name);
        return {
          ...actual,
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
  });
  return {
    requests,
    confirmations,
    errors,
    messages,
    commands,
    statusBar,
    timers,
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
    for (const serverUrl of [SERVER, "http://localhost:3000"]) {
      const harness = createHarness({ development });
      await harness.pair({ serverUrl });
      assert.equal(harness.errors.length, 0);
      assert.equal(
        harness.requests[0].url,
        serverUrl + "/api/student/editor/pair",
      );
      assert.match(harness.confirmations[0], /좌석/);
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
  assert.match(harness.confirmations[1], /dslab-teaching-assistant\.com/);
  await harness.deactivate();
});

test("declining server confirmation sends neither ticket nor workspace data", async () => {
  const harness = createHarness({ confirmation: "취소" });
  await harness.pair();
  assert.match(harness.confirmations[0], /dslab-teaching-assistant\.com/);
  assert.deepEqual(harness.requests, []);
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
  await development.pair({ serverUrl: "http://localhost:3000" });
  await development.deactivate();
  const normalWindow = createHarness({ secrets });
  await new Promise(setImmediate);
  assert.equal(
    normalWindow.requests[0].url,
    "http://localhost:3000/api/student/editor/resume",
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
    serverUrl: "http://localhost:3000",
    ticket: "C".repeat(43),
  });
  assert.equal(harness.confirmations.length, 2);
  assert.deepEqual(
    harness.requests.map(({ url }) => url),
    [
      SERVER + "/api/student/editor/pair",
      "http://localhost:3000/api/student/editor/pair",
      SERVER + "/api/student/suspend",
    ],
  );
  assert.equal(
    harness.requests[1].headers.Authorization,
    "Bearer " + "C".repeat(43),
  );
  assert.equal(
    JSON.parse([...values.values()][0]).serverUrl,
    "http://localhost:3000",
  );
  await harness.deactivate();
});

test("additional consent can re-pair the same seat with a new ticket in the current window", async () => {
  const harness = createHarness();
  const identity = { clientId: randomUUID(), runId: randomUUID() };
  await harness.pair(identity);
  await harness.pair({ ...identity, ticket: "C".repeat(43) });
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
    serverUrl: "http://localhost:3000",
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
  const serverWindow = createHarness({ folders: [projectRoot], secrets });
  await new Promise(setImmediate);
  assert.deepEqual(serverWindow.requests, []);
  await serverWindow.pair(identity);
  assert.deepEqual(serverWindow.requests, []);
  await serverWindow.deactivate();
  assert.equal(values.size, 1);
  await firstWindow.deactivate();
  assert.equal(firstWindow.requests.at(-1).packet.body.preserveSession, true);
  // Open Folder 및 종료 후 새 창은 새로운 확장 호스트에서 같은 토큰을 복원한다.
  const newWindow = createHarness({ secrets });
  await new Promise(setImmediate);
  assert.equal(
    newWindow.requests[0].url,
    identity.serverUrl + "/api/student/editor/resume",
  );
  assert.equal(newWindow.requests[0].headers.Authorization, "Bearer " + TOKEN);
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
    }),
    registerEligibleWindow: (hostId, folders) =>
      actual.registerEligibleWindow(hostId, folders, { home }),
    unregisterEligibleWindow: (hostId) =>
      actual.unregisterEligibleWindow(hostId, home),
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

  // 기존 창에서 서버 프로젝트 폴더로 전환했다가 새 폴더(folderA)로 바꿔도 자동으로 재연동된다.
  newWindow.setFolders([projectRoot]);
  await new Promise(setImmediate);
  assert.equal(newWindow.requests.at(-1).url, SERVER + "/api/student/suspend");
  assert.equal(newWindow.requests.at(-1).packet.body.preserveSession, true);
  newWindow.setFolders([folderA]);
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(
    newWindow.requests.at(-1).url,
    SERVER + "/api/student/editor/resume",
  );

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
    }),
    registerEligibleWindow: (hostId, folders) =>
      actual.registerEligibleWindow(hostId, folders, { home }),
    unregisterEligibleWindow: (hostId) =>
      actual.unregisterEligibleWindow(hostId, home),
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
    folders: [practiceDir],
    workspaceOverrides: overrides,
  });
  const serverWindow = createHarness({
    folders: [projectRoot],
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
    registerEligibleWindow: (hostId, folders) =>
      actual.registerEligibleWindow(hostId, folders, { home }),
    unregisterEligibleWindow: (hostId) =>
      actual.unregisterEligibleWindow(hostId, home),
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
    folders: [folderA],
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

  // 서버 프로젝트 창은 저장된 운영 세션을 복원하지 않는다.
  const serverWindow = createHarness({
    folders: [projectRoot],
    secrets,
    workspaceOverrides: overrides,
  });
  await new Promise(setImmediate);
  assert.deepEqual(serverWindow.requests, []);
  await serverWindow.deactivate();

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
