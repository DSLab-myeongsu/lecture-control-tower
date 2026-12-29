const fs = require("node:fs");
const { homedir } = require("node:os");
const {
  dirname,
  join,
  relative,
  isAbsolute,
  resolve,
  sep,
} = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");
const {
  LOCAL_SERVER,
  PRODUCTION_SERVER,
  UUID,
  parseConnectionIdentity,
} = require("./connectionIdentity");

const {
  readProcessTable,
  processIdentity,
  sameProcess,
  ancestorIdentities,
  isServerWindow,
} = require("./processIdentity");

const WINDOW_TTL_MS = 30_000;
const LAUNCH_TTL_MS = 60_000;

function canonicalPath(path) {
  const absolute = fs.realpathSync.native(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function contains(parent, child) {
  const difference = relative(parent, child);
  return (
    difference === "" ||
    (!isAbsolute(difference) &&
      difference !== ".." &&
      !difference.startsWith(".." + sep))
  );
}

function projectRootFor(folder) {
  for (let current = folder; ; current = dirname(current)) {
    if (
      [
        "scripts/dev.mjs",
        "server/src/index.js",
        "extension/vscode-extension/package.json",
      ].every((marker) => fs.existsSync(join(current, marker)))
    )
      return current;
    if (dirname(current) === current) return undefined;
  }
}

function localFolders(workspaceFolders) {
  try {
    const folders = (workspaceFolders ?? []).map(({ uri }) => {
      if (uri.scheme !== "file") throw Error("Local workspace required");
      return canonicalPath(uri.fsPath);
    });
    return folders.length ? folders : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function stateDir(home = homedir()) {
  return join(home, ".lecture-control-tower");
}

function windowsDir(home = homedir()) {
  return join(stateDir(home), "windows");
}

function ensureSecureDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (
    !stat.isDirectory() ||
    (process.platform !== "win32" && stat.mode & 0o077)
  )
    throw Error("Unsafe development launch directory");
}

function atomicWriteJson(path, value) {
  ensureSecureDirectory(dirname(path));
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), {
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(temporary, path);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// 서버 소스 수집 방지 전용 정책이며 창 연동 여부에는 사용하지 않는다.
function isServerProjectWorkspace(workspaceFolders, projectRoot) {
  const entries = workspaceFolders ?? [];
  if (!entries.length || !projectRoot) return false;
  let knownRoot;
  try {
    knownRoot = canonicalPath(projectRoot);
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry?.uri?.scheme !== "file" || !entry.uri.fsPath) continue;
    let folder;
    try {
      folder = canonicalPath(entry.uri.fsPath);
    } catch {
      continue;
    }
    // 같은 이름이나 구조의 다른 프로젝트는 현재 서버의 경로가 아니다.
    const practice = join(knownRoot, "test-workspace");
    if (
      !contains(practice, folder) &&
      (contains(knownRoot, folder) || contains(folder, knownRoot))
    )
      return true;
  }
  return false;
}

// 개발 환경의 로컬 실습 자료 수집 범위.
function isDevelopmentWorkspaceEligible(workspaceFolders, projectRoot) {
  const folders = localFolders(workspaceFolders);
  if (!folders) return false;
  try {
    if (projectRoot) canonicalPath(projectRoot);
    return !isServerProjectWorkspace(workspaceFolders, projectRoot);
  } catch {
    return false;
  }
}

function isWorkspaceShareable(workspaceFolders, serverUrl, projectRoot) {
  if (serverUrl === LOCAL_SERVER)
    return isDevelopmentWorkspaceEligible(workspaceFolders, projectRoot);
  return (
    Boolean(workspaceFolders?.length) &&
    !isServerProjectWorkspace(workspaceFolders, projectRoot)
  );
}

function launchPath(workspace, home = homedir()) {
  const key = createHash("sha256").update(workspace).digest("hex");
  return join(stateDir(home), "launch-" + key + ".json");
}

function targetedLaunchPath(hostId, home = homedir()) {
  if (typeof hostId !== "string" || !UUID.test(hostId))
    throw Error("Invalid hostId");
  return join(stateDir(home), `launch-host-${hostId}.json`);
}

function windowLaunchPath(home = homedir()) {
  return join(stateDir(home), "launch-window.json");
}

function localServerRuntimePath(home = homedir()) {
  return join(stateDir(home), "server-runtime.json");
}

function scheduleLaunchExpiry(path, id) {
  const cancel = () => {
    try {
      if (JSON.parse(fs.readFileSync(path, "utf8")).id !== id) return false;
      fs.unlinkSync(path);
      return true;
    } catch {
      return false;
    }
  };
  const expirationTimer = setTimeout(cancel, LAUNCH_TTL_MS);
  expirationTimer.unref();
  return cancel;
}

// 티켓은 프로젝트 파일이나 CLI 인자에 넣지 않고 사용자 홈의 제한된 임시 파일로 전달한다.
function writeDevelopmentLaunch(projectRoot, identity, home = homedir()) {
  const root = canonicalPath(projectRoot);
  const workspace = canonicalPath(join(root, "test-workspace"));
  if (workspace !== join(root, "test-workspace"))
    throw Error("Invalid test-workspace");
  const path = launchPath(workspace, home);
  const launch = {
    id: randomUUID(),
    projectRoot: root,
    workspace,
    identity,
    expiresAt: Date.now() + LAUNCH_TTL_MS,
  };
  atomicWriteJson(path, launch);
  const cancel = scheduleLaunchExpiry(path, launch.id);
  return { workspace, cancel };
}

function launchWorkspace(workspaceFolders) {
  const folders = localFolders(workspaceFolders);
  if (folders?.length !== 1) return null;
  const workspace = folders[0];
  const root = projectRootFor(workspace);
  if (!root || workspace !== join(root, "test-workspace")) return null;
  return { workspace, root };
}

function isPracticeWorkspace(workspaceFolders, projectRoot) {
  try {
    const target = launchWorkspace(workspaceFolders);
    return Boolean(target && target.root === canonicalPath(projectRoot));
  } catch {
    return false;
  }
}

function takeDevelopmentLaunch(
  workspaceFolders,
  home = homedir(),
  now = Date.now(),
) {
  const target = launchWorkspace(workspaceFolders);
  if (!target) return null;
  const { workspace, root } = target;
  const path = launchPath(workspace, home);
  const claim = path + "." + randomUUID() + ".tmp";
  try {
    // 원자적 이름 변경으로 같은 폴더가 여러 창에 열려 있어도 티켓은 한 번만 소비한다.
    fs.renameSync(path, claim);
  } catch {
    return null;
  }
  try {
    const launch = JSON.parse(fs.readFileSync(claim, "utf8"));
    if (
      launch.workspace !== workspace ||
      launch.projectRoot !== root ||
      !Number.isFinite(launch.expiresAt) ||
      launch.expiresAt <= now
    )
      return null;
    const identity = parseConnectionIdentity(JSON.stringify(launch.identity));
    return identity.serverUrl === LOCAL_SERVER
      ? { identity, projectRoot: root }
      : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(claim, { force: true });
  }
}

function writeLocalServerRuntime(
  { projectRoot, runId, developmentMode = false, pid = process.pid },
  home = homedir(),
  { processTable = readProcessTable({ fresh: true }) } = {},
) {
  const root = canonicalPath(projectRoot);
  const path = localServerRuntimePath(home);
  const record = {
    pid,
    processIdentity: processIdentity(processTable.get(pid)),
    ancestors: ancestorIdentities(pid, processTable),
    projectRoot: root,
    runId,
    developmentMode: developmentMode === true,
    startedAt: Date.now(),
  };
  atomicWriteJson(path, record);
  return () => clearRuntimeRecord(record, home);
}

function clearRuntimeRecord(expected, home) {
  const current = readLocalServerRuntimeMarker(home);
  if (
    !current ||
    current.pid !== expected.pid ||
    current.runId !== expected.runId ||
    current.startedAt !== expected.startedAt
  )
    return false;
  try {
    fs.rmSync(localServerRuntimePath(home), { force: true });
    return true;
  } catch {
    return false;
  }
}

// Windows의 강제 프로세스 트리 종료나 watch 재실행에서도 해당 실행기의 서버만 정리한다.
function clearLocalServerRuntimeForLauncher(
  launcherIdentity,
  home = homedir(),
) {
  const record = readLocalServerRuntimeMarker(home);
  return Boolean(
    Array.isArray(record?.ancestors) &&
    record.ancestors.some((ancestor) =>
      sameProcess(ancestor, launcherIdentity),
    ) &&
    clearRuntimeRecord(record, home),
  );
}

function readLocalServerRuntimeMarker(home = homedir()) {
  try {
    const record = JSON.parse(
      fs.readFileSync(localServerRuntimePath(home), "utf8"),
    );
    return record &&
      typeof record.projectRoot === "string" &&
      typeof record.runId === "string"
      ? record
      : null;
  } catch {
    return null;
  }
}

// PID 조회가 일시적으로 실패해도 서버 프로젝트의 자료 수집 제한은 유지한다.
function readLocalServerProjectRoot(home = homedir()) {
  return readLocalServerRuntimeMarker(home)?.projectRoot;
}

function readLocalServerRuntime(
  home = homedir(),
  { checkPid = isPidAlive, processTable } = {},
) {
  try {
    const record = readLocalServerRuntimeMarker(home);
    if (!record) return null;
    if (!checkPid(record.pid)) {
      clearRuntimeRecord(record, home);
      return null;
    }
    if (
      !sameProcess(
        record.processIdentity,
        (processTable ?? readProcessTable()).get(record.pid),
      )
    )
      return null;
    return record;
  } catch {
    return null;
  }
}

function registerWindow(
  hostId,
  workspaceFolders,
  {
    home = homedir(),
    pid = process.pid,
    now = Date.now(),
    terminalIdentities = [],
    processTable = readProcessTable(),
  } = {},
) {
  if (typeof hostId !== "string" || !UUID.test(hostId)) return;
  ensureSecureDirectory(stateDir(home));
  const dir = windowsDir(home);
  ensureSecureDirectory(dir);
  const path = join(dir, `${hostId}.json`);
  atomicWriteJson(path, {
    hostId,
    pid,
    updatedAt: now,
    hasWorkspace: Boolean(workspaceFolders?.length),
    processIdentity: processIdentity(processTable.get(pid)),
    terminalIdentities: terminalIdentities.filter((terminal) =>
      sameProcess(terminal, processTable.get(terminal.pid)),
    ),
  });
}

function unregisterWindow(hostId, home = homedir()) {
  if (typeof hostId !== "string" || !UUID.test(hostId)) return;
  try {
    fs.rmSync(join(windowsDir(home), `${hostId}.json`), { force: true });
  } catch {}
}

function listEligibleWindows({
  home = homedir(),
  excludeHostId,
  runtime = readLocalServerRuntime(home),
  now = Date.now(),
  checkPid = isPidAlive,
  processTable = readProcessTable(),
} = {}) {
  const dir = windowsDir(home);
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const active = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const path = join(dir, name);
    try {
      const record = JSON.parse(fs.readFileSync(path, "utf8"));
      if (
        !record ||
        typeof record.hostId !== "string" ||
        !UUID.test(record.hostId) ||
        !Number.isFinite(record.updatedAt) ||
        now - record.updatedAt > WINDOW_TTL_MS ||
        !checkPid(record.pid)
      ) {
        fs.rmSync(path, { force: true });
        continue;
      }
      // 조회 직후 시작한 창은 다음 갱신에서 확인할 수 있으므로 기록을 삭제하지 않는다.
      if (
        record.hostId === excludeHostId ||
        !sameProcess(record.processIdentity, processTable.get(record.pid))
      )
        continue;
      const liveTerminals = (record.terminalIdentities ?? []).filter(
        (terminal) => sameProcess(terminal, processTable.get(terminal.pid)),
      );
      if (isServerWindow(runtime, liveTerminals)) continue;
      active.push({
        hostId: record.hostId,
        pid: record.pid,
        updatedAt: record.updatedAt,
        hasWorkspace: record.hasWorkspace === true,
      });
    } catch {
      try {
        fs.rmSync(path, { force: true });
      } catch {}
    }
  }
  active.sort(
    (left, right) =>
      Number(right.hasWorkspace) - Number(left.hasWorkspace) ||
      right.updatedAt - left.updatedAt,
  );
  return active;
}

function writeTargetedLaunch(
  targetHostId,
  identity,
  {
    projectRoot,
    openPracticeWorkspace = false,
    home = homedir(),
    now = Date.now(),
  } = {},
) {
  const path = targetedLaunchPath(targetHostId, home);
  const launch = {
    id: randomUUID(),
    targetHostId,
    ...(openPracticeWorkspace ? { openPracticeWorkspace: true } : {}),
    ...(projectRoot ? { projectRoot: canonicalPath(projectRoot) } : {}),
    identity,
    expiresAt: now + LAUNCH_TTL_MS,
  };
  atomicWriteJson(path, launch);
  const cancel = scheduleLaunchExpiry(path, launch.id);
  return { cancel };
}

function takeTargetedLaunch(hostId, home = homedir(), now = Date.now()) {
  let path;
  try {
    path = targetedLaunchPath(hostId, home);
  } catch {
    return null;
  }
  const claim = `${path}.${randomUUID()}.tmp`;
  try {
    fs.renameSync(path, claim);
  } catch {
    return null;
  }
  try {
    const launch = JSON.parse(fs.readFileSync(claim, "utf8"));
    if (
      launch.targetHostId !== hostId ||
      !Number.isFinite(launch.expiresAt) ||
      launch.expiresAt <= now
    )
      return null;
    const identity = parseConnectionIdentity(JSON.stringify(launch.identity));
    return {
      identity,
      ...(launch.openPracticeWorkspace === true &&
      identity.serverUrl === LOCAL_SERVER
        ? { openPracticeWorkspace: true }
        : {}),
      ...(typeof launch.projectRoot === "string"
        ? { projectRoot: launch.projectRoot }
        : {}),
    };
  } catch {
    return null;
  } finally {
    fs.rmSync(claim, { force: true });
  }
}

function writeWindowLaunch(
  identity,
  { projectRoot, workspace, home = homedir(), now = Date.now() } = {},
) {
  const path = windowLaunchPath(home);
  const resolvedRoot = projectRoot ? canonicalPath(projectRoot) : undefined;
  const resolvedWorkspace = workspace ? canonicalPath(workspace) : undefined;
  const launch = {
    id: randomUUID(),
    ...(resolvedRoot ? { projectRoot: resolvedRoot } : {}),
    ...(resolvedWorkspace ? { workspace: resolvedWorkspace } : {}),
    identity,
    expiresAt: now + LAUNCH_TTL_MS,
  };
  atomicWriteJson(path, launch);
  const cancel = scheduleLaunchExpiry(path, launch.id);
  return { workspace: resolvedWorkspace, cancel };
}

function takeWindowLaunch(
  _workspaceFolders,
  home = homedir(),
  now = Date.now(),
  projectRoot,
) {
  const knownRoot = projectRoot;
  const path = windowLaunchPath(home);
  const claim = `${path}.${randomUUID()}.tmp`;
  try {
    fs.renameSync(path, claim);
  } catch {
    return null;
  }
  try {
    const launch = JSON.parse(fs.readFileSync(claim, "utf8"));
    if (!Number.isFinite(launch.expiresAt) || launch.expiresAt <= now)
      return null;
    const effectiveRoot =
      typeof launch.projectRoot === "string" ? launch.projectRoot : knownRoot;
    const identity = parseConnectionIdentity(JSON.stringify(launch.identity));
    return {
      identity,
      ...(typeof effectiveRoot === "string"
        ? { projectRoot: effectiveRoot }
        : {}),
    };
  } catch {
    return null;
  } finally {
    fs.rmSync(claim, { force: true });
  }
}

async function openNewVscodeWindow({
  workspace,
  projectRoot,
  platform = process.platform,
  environment = process.env,
  spawnProcess = spawn,
  pathExists = fs.existsSync,
} = {}) {
  const isWindows = platform === "win32";
  const candidates = isWindows
    ? [
        environment.LOCALAPPDATA &&
          resolve(
            environment.LOCALAPPDATA,
            "Programs/Microsoft VS Code/Code.exe",
          ),
        environment.ProgramFiles &&
          resolve(environment.ProgramFiles, "Microsoft VS Code/Code.exe"),
        environment["ProgramFiles(x86)"] &&
          resolve(
            environment["ProgramFiles(x86)"],
            "Microsoft VS Code/Code.exe",
          ),
      ].filter(Boolean)
    : platform === "darwin"
      ? ["/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"]
      : [];
  const vscodeExecutable =
    environment.LCT_CODE_EXE ||
    candidates.find(pathExists) ||
    (isWindows ? "code.cmd" : "code");

  const vscodeEnvironment = { ...environment };
  for (const key of [
    "LCT_DEV_CONNECTION",
    "LCT_DEV_LAUNCH_TOKEN",
    "STUDENT_ACCESS_CODE",
    "DASHBOARD_ACCESS_CODE",
    "INSTRUCTOR_ACCESS_CODE",
    "OPENROUTER_API_KEY",
    "REPORT_OPENROUTER_API_KEY",
    "TAVILY_API_KEY",
    "REPORT_TAVILY_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "CLOUDFLARE_TUNNEL_TOKEN",
    "TUNNEL_TOKEN",
  ])
    delete vscodeEnvironment[key];
  for (const environmentKey of Object.keys(vscodeEnvironment)) {
    if (
      environmentKey.startsWith("VSCODE_") ||
      environmentKey === "ELECTRON_RUN_AS_NODE"
    ) {
      delete vscodeEnvironment[environmentKey];
    }
  }

  const args = workspace ? ["--new-window", workspace] : ["--new-window"];
  const isBatch = isWindows && /\.(?:cmd|bat)$/i.test(vscodeExecutable);
  const vscodeProcess = spawnProcess(vscodeExecutable, args, {
    cwd: projectRoot || process.cwd(),
    env: vscodeEnvironment,
    detached: true,
    stdio: "ignore",
    ...(isBatch ? { shell: true } : {}),
  });

  await new Promise((resolveLaunch, rejectLaunch) => {
    let startupTimer;
    function fail(message) {
      clearTimeout(startupTimer);
      rejectLaunch(new Error(message));
    }
    vscodeProcess.once("error", (error) => {
      fail(
        `VS Code 실행 실패: ${error.message}. LCT_CODE_EXE 또는 PATH를 확인하세요.`,
      );
    });
    vscodeProcess.once("spawn", () => {
      startupTimer = setTimeout(resolveLaunch, 500);
    });
    vscodeProcess.once("exit", (exitCode, signal) => {
      clearTimeout(startupTimer);
      if (exitCode === 0) resolveLaunch();
      else fail(`VS Code 실행 실패: ${signal ?? exitCode}.`);
    });
    vscodeProcess.unref?.();
  });
}

module.exports = {
  LOCAL_SERVER,
  PRODUCTION_SERVER,
  isServerProjectWorkspace,
  isDevelopmentWorkspaceEligible,
  isWorkspaceShareable,
  isPracticeWorkspace,
  isServerWindow,
  writeDevelopmentLaunch,
  takeDevelopmentLaunch,
  writeLocalServerRuntime,
  clearLocalServerRuntimeForLauncher,
  readLocalServerRuntime,
  readLocalServerRuntimeMarker,
  readLocalServerProjectRoot,
  registerWindow,
  unregisterWindow,
  listEligibleWindows,
  writeTargetedLaunch,
  takeTargetedLaunch,
  writeWindowLaunch,
  takeWindowLaunch,
  openNewVscodeWindow,
};
