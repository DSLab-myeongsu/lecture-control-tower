const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  mkdtempSync,
  rmSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
} = require("node:fs");
const { resolve, dirname, join } = require("node:path");
const { tmpdir } = require("node:os");
const { randomUUID } = require("node:crypto");
const {
  writeDevelopmentLaunch,
  takeDevelopmentLaunch,
  isDevelopmentWorkspaceEligible,
} = require("../../src/network/developmentWorkspace");

const projectRoot = resolve(__dirname, "../../../..");
const practice = join(projectRoot, "test-workspace");
const canonicalPath = (path) =>
  process.platform === "win32" ? path.toLowerCase() : path;
const expectedProjectRoot = canonicalPath(projectRoot);
const expectedPractice = canonicalPath(practice);
const folders = (...paths) =>
  paths.map((fsPath) => ({ uri: { scheme: "file", fsPath } }));
const identity = {
  serverUrl: "http://127.0.0.1:3000",
  seatId: "seat-1",
  clientId: randomUUID(),
  runId: randomUUID(),
  ticket: "A".repeat(43),
};

test("only the exact test workspace receives the one-time handoff; the project stays excluded", (t) => {
  const home = mkdtempSync(join(tmpdir(), "lct-launch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const launch = writeDevelopmentLaunch(projectRoot, identity, home);
  assert.equal(launch.workspace, expectedPractice);
  assert.equal(takeDevelopmentLaunch(folders(projectRoot), home), null);
  assert.equal(
    takeDevelopmentLaunch(folders(join(projectRoot, "server")), home),
    null,
  );
  assert.equal(takeDevelopmentLaunch(folders(home), home), null);
  assert.deepEqual(takeDevelopmentLaunch(folders(practice), home), {
    identity,
    projectRoot: expectedProjectRoot,
  });
  assert.equal(takeDevelopmentLaunch(folders(practice), home), null);
  assert.deepEqual(readdirSync(join(home, ".lecture-control-tower")), []);
});

test("cancelled and expired handoffs cannot be paired", (t) => {
  const home = mkdtempSync(join(tmpdir(), "lct-launch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const launch = writeDevelopmentLaunch(projectRoot, identity, home);
  launch.cancel();
  assert.equal(takeDevelopmentLaunch(folders(practice), home), null);
  writeDevelopmentLaunch(projectRoot, identity, home);
  assert.equal(
    takeDevelopmentLaunch(folders(practice), home, Date.now() + 61_000),
    null,
  );
  assert.deepEqual(readdirSync(join(home, ".lecture-control-tower")), []);
});

test("development collection protects only the actual server root, ancestor, empty and mixed workspaces", (t) => {
  const outside = mkdtempSync(join(tmpdir(), "lct-practice-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  assert.equal(
    isDevelopmentWorkspaceEligible(folders(practice), projectRoot),
    true,
  );
  assert.equal(
    isDevelopmentWorkspaceEligible(folders(outside), projectRoot),
    true,
  );
  for (const workspace of [
    folders(projectRoot),
    folders(join(projectRoot, "server")),
    folders(dirname(projectRoot)),
    folders(outside, join(projectRoot, "extension")),
    [],
    [{ uri: { scheme: "vscode-remote", fsPath: outside } }],
  ])
    assert.equal(isDevelopmentWorkspaceEligible(workspace, projectRoot), false);
  // 구조가 같더라도 실제 실행 경로가 확인되지 않은 폴더는 차단하지 않는다.
  assert.equal(
    isDevelopmentWorkspaceEligible(folders(join(projectRoot, "server"))),
    true,
  );
});

const { EventEmitter } = require("node:events");
const {
  PRODUCTION_SERVER,
  isServerProjectWorkspace,
  isWorkspaceShareable,
  writeLocalServerRuntime,
  readLocalServerRuntime,
  registerWindow,
  unregisterWindow,
  listEligibleWindows,
  writeTargetedLaunch,
  takeTargetedLaunch,
  writeWindowLaunch,
  takeWindowLaunch,
  openNewVscodeWindow,
} = require("../../src/network/developmentWorkspace");

const productionIdentity = {
  ...identity,
  serverUrl: PRODUCTION_SERVER,
};

test("production collection policy protects server folders independently of linking", (t) => {
  const outside = mkdtempSync(join(tmpdir(), "lct-prod-practice-"));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  assert.equal(
    isServerProjectWorkspace(folders(projectRoot), projectRoot),
    true,
  );
  assert.equal(
    isServerProjectWorkspace(folders(join(projectRoot, "server")), projectRoot),
    true,
  );
  assert.equal(
    isServerProjectWorkspace(folders(dirname(projectRoot)), projectRoot),
    true,
  );
  assert.equal(
    isServerProjectWorkspace(
      folders(outside, join(projectRoot, "extension")),
      projectRoot,
    ),
    true,
  );
  assert.equal(
    isWorkspaceShareable(folders(projectRoot), PRODUCTION_SERVER, projectRoot),
    false,
  );
  assert.equal(
    isWorkspaceShareable(folders(practice), PRODUCTION_SERVER, projectRoot),
    true,
  );
  assert.equal(
    isWorkspaceShareable(folders(outside), PRODUCTION_SERVER, projectRoot),
    true,
  );
  assert.equal(isWorkspaceShareable([], PRODUCTION_SERVER, projectRoot), false);
});

test("development collection policy does not share empty or protected workspaces", () => {
  assert.equal(
    isWorkspaceShareable([], identity.serverUrl, projectRoot),
    false,
  );
  assert.equal(
    isWorkspaceShareable(undefined, identity.serverUrl, projectRoot),
    false,
  );
  assert.equal(isDevelopmentWorkspaceEligible([], projectRoot), false);
  assert.equal(
    isWorkspaceShareable(folders(projectRoot), identity.serverUrl, projectRoot),
    false,
  );
  assert.equal(
    isWorkspaceShareable(
      [{ uri: { scheme: "vscode-remote", fsPath: practice } }],
      identity.serverUrl,
      projectRoot,
    ),
    false,
  );
});

test("local server runtime marker tracks active runId and cleans up on shutdown", (t) => {
  const home = mkdtempSync(join(tmpdir(), "lct-runtime-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runId = randomUUID();
  const cleanup = writeLocalServerRuntime(
    { projectRoot, runId, developmentMode: false },
    home,
  );
  const runtime = readLocalServerRuntime(home);
  assert.equal(runtime.runId, runId);
  assert.equal(runtime.projectRoot, expectedProjectRoot);
  assert.equal(runtime.developmentMode, false);
  assert.equal(readLocalServerRuntime(home, { checkPid: () => false }), null);
  cleanup();
  assert.equal(readLocalServerRuntime(home), null);
});

test("eligible window registry lists live windows, excludes self, and prunes stale entries", (t) => {
  const home = mkdtempSync(join(tmpdir(), "lct-windows-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const now = Date.now();
  const selfId = randomUUID();
  const emptyWindowId = randomUUID();
  const workspaceWindowId = randomUUID();
  const expiredWindowId = randomUUID();
  registerWindow(selfId, folders(practice), { home, now });
  registerWindow(emptyWindowId, [], { home, now: now + 10 });
  registerWindow(workspaceWindowId, folders(practice), {
    home,
    now,
  });
  registerWindow(expiredWindowId, folders(practice), {
    home,
    now: now - 60_000,
  });
  const listed = listEligibleWindows({ home, excludeHostId: selfId, now });
  assert.deepEqual(
    listed.map((entry) => entry.hostId),
    [workspaceWindowId, emptyWindowId],
  );
  unregisterWindow(workspaceWindowId, home);
  assert.deepEqual(
    listEligibleWindows({ home, excludeHostId: selfId, now }).map(
      (entry) => entry.hostId,
    ),
    [emptyWindowId],
  );
});

test("registry filters only the host with a terminal in the server ancestry", (t) => {
  const {
    readProcessTable,
    processIdentity,
  } = require("../../src/network/processIdentity");
  const terminal = processIdentity(readProcessTable().get(process.pid));
  const home = mkdtempSync(join(tmpdir(), "lct-windows-before-server-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ownerId = randomUUID();
  const sameFolderId = randomUUID();
  registerWindow(ownerId, folders(practice), {
    home,
    terminalIdentities: [terminal],
  });
  registerWindow(sameFolderId, folders(practice), { home });
  const listed = (runtime) =>
    listEligibleWindows({ home, runtime }).map((entry) => entry.hostId);
  assert.deepEqual(new Set(listed(null)), new Set([ownerId, sameFolderId]));
  assert.deepEqual(listed({ ancestors: [terminal] }), [sameFolderId]);
  assert.deepEqual(
    new Set(listed({ ancestors: [{ ...terminal, birth: "reused" }] })),
    new Set([ownerId, sameFolderId]),
  );
});

test("targeted and new-window handoffs are claimed once regardless of workspace path", (t) => {
  const home = mkdtempSync(join(tmpdir(), "lct-prod-handoff-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const hostA = randomUUID();
  const hostB = randomUUID();
  writeTargetedLaunch(hostA, productionIdentity, { projectRoot, home });
  assert.equal(takeTargetedLaunch(hostB, home), null);
  assert.deepEqual(takeTargetedLaunch(hostA, home), {
    identity: productionIdentity,
    projectRoot: expectedProjectRoot,
  });
  assert.equal(takeTargetedLaunch(hostA, home), null);

  writeWindowLaunch(productionIdentity, {
    projectRoot,
    workspace: practice,
    home,
  });
  // 연동 가능한 창에서는 프로젝트 폴더를 열어도 티켓을 받을 수 있다.
  assert.deepEqual(
    takeWindowLaunch(folders(projectRoot), home, Date.now(), projectRoot),
    {
      identity: productionIdentity,
      projectRoot: expectedProjectRoot,
    },
  );
  assert.equal(takeWindowLaunch([], home, Date.now(), projectRoot), null);
});

test("openNewVscodeWindow spawns a clean detached window without leaking secrets or VSCODE env", async () => {
  const childProcess = new EventEmitter();
  let unreferenced = false;
  childProcess.unref = () => {
    unreferenced = true;
  };
  let captured;
  const launch = openNewVscodeWindow({
    workspace: practice,
    projectRoot,
    platform: "linux",
    environment: {
      PATH: "/usr/bin",
      VSCODE_IPC_HOOK_CLI: "server-window-ipc",
      ELECTRON_RUN_AS_NODE: "1",
      STUDENT_ACCESS_CODE: "secret",
    },
    pathExists: () => false,
    spawnProcess(command, args, options) {
      captured = { command, args, options };
      return childProcess;
    },
  });
  childProcess.emit("spawn");
  childProcess.emit("exit", 0);
  await launch;
  assert.equal(unreferenced, true);
  assert.equal(captured.command, "code");
  assert.deepEqual(captured.args, ["--new-window", practice]);
  assert.equal(captured.options.env.VSCODE_IPC_HOOK_CLI, undefined);
  assert.equal(captured.options.env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(captured.options.env.STUDENT_ACCESS_CODE, undefined);
});

test("openNewVscodeWindow opens an empty new window without test-workspace when workspace is omitted", async () => {
  const childProcess = new EventEmitter();
  childProcess.unref = () => {};
  let captured;
  const launch = openNewVscodeWindow({
    projectRoot,
    platform: "linux",
    environment: { PATH: "/usr/bin" },
    pathExists: () => false,
    spawnProcess(command, args, options) {
      captured = { command, args, options };
      return childProcess;
    },
  });
  childProcess.emit("spawn");
  childProcess.emit("exit", 0);
  await launch;
  assert.equal(captured.command, "code");
  assert.deepEqual(captured.args, ["--new-window"]);
});

test("another project copy with the same name and server structure is shareable in both environments", (t) => {
  const copyParent = mkdtempSync(join(tmpdir(), "lct-old-copy-"));
  t.after(() => rmSync(copyParent, { recursive: true, force: true }));
  const copyRoot = join(copyParent, require("node:path").basename(projectRoot));
  for (const marker of [
    "scripts/dev.mjs",
    "server/src/index.js",
    "extension/vscode-extension/package.json",
  ]) {
    const path = join(copyRoot, marker);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }
  for (const serverUrl of [identity.serverUrl, PRODUCTION_SERVER]) {
    assert.equal(
      isWorkspaceShareable(folders(copyRoot), serverUrl, projectRoot),
      true,
    );
    assert.equal(isWorkspaceShareable(folders(copyRoot), serverUrl), true);
    assert.equal(
      isWorkspaceShareable(folders(projectRoot), serverUrl, projectRoot),
      false,
    );
  }
});
