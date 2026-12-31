const fs = require("node:fs");
const { execFile, execFileSync } = require("node:child_process");
const { promisify } = require("node:util");

const validPid = (pid) => Number.isSafeInteger(pid) && pid > 0;
const validIdentity = (identity) =>
  validPid(identity?.pid) &&
  typeof identity.birth === "string" &&
  identity.birth.length > 0;

function sameProcess(left, right) {
  return (
    validIdentity(left) &&
    validIdentity(right) &&
    left.pid === right.pid &&
    left.birth === right.birth
  );
}

const WINDOWS_CONSOLE_HELPERS = new Set(["conhost.exe", "openconsole.exe"]);

function entry(pid, ppid, startedAt, scope, name) {
  if (!validPid(pid) || !/^\d+$/.test(startedAt)) return null;
  const trimmedName = typeof name === "string" ? name.trim() : "";
  return trimmedName
    ? { pid, ppid, startedAt, birth: scope + ":" + startedAt, name: trimmedName }
    : { pid, ppid, startedAt, birth: scope + ":" + startedAt };
}

function parseLinuxStat(text, bootId) {
  // comm에는 공백과 닫는 괄호가 포함될 수 있어 마지막 괄호 뒤부터 읽는다.
  const end = text.lastIndexOf(")");
  const fields = text
    .slice(end + 2)
    .trim()
    .split(/\s+/);
  if (end < 0 || fields[0] === "Z" || fields[0] === "X") return null;
  return entry(
    Number(text.slice(0, text.indexOf(" "))),
    Number(fields[1]),
    fields[19] ?? "",
    bootId,
  );
}

function parseWindowsProcesses(text) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return null;
      const parts = trimmed.split(",");
      const [pid, ppid, startedAt] = parts;
      const name = parts.length > 3 ? parts.slice(3).join(",") : "";
      return entry(Number(pid), Number(ppid), startedAt ?? "", "win32", name);
    })
    .filter(Boolean);
}

function parseMacProcesses(text) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/);
      if (!match) return null;
      const startedAt = Date.parse(match[3]);
      return entry(
        Number(match[1]),
        Number(match[2]),
        String(startedAt),
        "darwin",
      );
    })
    .filter(Boolean);
}

let cachedTable;
let cachedAt = 0;
let refreshTask;
const CACHE_MS = 3000;

function readLinuxProcesses() {
  const entries = [];
  const bootId = fs
    .readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
    .trim();
  for (const name of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const result = parseLinuxStat(
        fs.readFileSync("/proc/" + name + "/stat", "utf8"),
        bootId,
      );
      if (result) entries.push(result);
    } catch {
      // 조회 중 종료되거나 접근할 수 없는 개별 프로세스는 제외한다.
    }
  }
  return entries;
}

function processCommand() {
  const options = {
    encoding: "utf8",
    timeout: 4000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  };
  if (process.platform === "win32")
    return {
      executable: "powershell.exe",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name | ForEach-Object { if ($_.CreationDate) { '{0},{1},{2},{3}' -f $_.ProcessId,$_.ParentProcessId,$_.CreationDate.ToUniversalTime().Ticks,$_.Name } }",
      ],
      options,
      parse: parseWindowsProcesses,
    };
  if (process.platform === "darwin")
    return {
      executable: "/bin/ps",
      args: ["-axo", "pid=,ppid=,lstart="],
      options: { ...options, env: { ...process.env, LC_ALL: "C" } },
      parse: parseMacProcesses,
    };
  return null;
}

function cacheEntries(entries) {
  cachedTable = new Map(
    entries.map((processEntry) => [processEntry.pid, processEntry]),
  );
  cachedAt = Date.now();
  return cachedTable;
}

function isCacheCurrent() {
  return cachedTable && Date.now() - cachedAt < CACHE_MS;
}

// 서버 초기화와 테스트용 동기 조회. 명령줄과 환경 변수는 수집하지 않는다.
function readProcessTable({ fresh = false } = {}) {
  if (!fresh && isCacheCurrent()) return cachedTable;
  try {
    if (process.platform === "linux") return cacheEntries(readLinuxProcesses());
    const command = processCommand();
    if (command)
      return cacheEntries(
        command.parse(
          execFileSync(command.executable, command.args, command.options),
        ),
      );
  } catch {}
  return cacheEntries([]);
}

// 확장 호스트에서는 OS 도구 실행을 비동기로 처리하여 UI를 차단하지 않는다.
async function refreshProcessTable({ fresh = false } = {}) {
  if (refreshTask) return refreshTask;
  if (!fresh && isCacheCurrent()) return cachedTable;
  if (process.platform === "linux") return readProcessTable({ fresh: true });
  refreshTask = (async () => {
    try {
      const command = processCommand();
      if (command) {
        const { stdout } = await promisify(execFile)(
          command.executable,
          command.args,
          command.options,
        );
        return cacheEntries(command.parse(stdout));
      }
    } catch {}
    // 조회 실패 시 경로 기반 추정으로 되돌아가지 않는다.
    return cacheEntries([]);
  })().finally(() => {
    refreshTask = undefined;
  });
  return refreshTask;
}

function processIdentity(processEntry) {
  return validIdentity(processEntry)
    ? { pid: processEntry.pid, birth: processEntry.birth }
    : null;
}

function ancestorIdentities(pid, processTable) {
  const ancestors = [];
  const visited = new Set([pid]);
  let child = processTable.get(pid);
  while (child && validPid(child.ppid) && !visited.has(child.ppid)) {
    const parent = processTable.get(child.ppid);
    // Windows의 종료된 부모 PID가 재사용된 경우 잘못된 계층 연결을 방지한다.
    if (!parent || BigInt(parent.startedAt) > BigInt(child.startedAt)) break;
    visited.add(parent.pid);
    ancestors.push(processIdentity(parent));
    child = parent;
  }
  return ancestors;
}

function isServerWindow(runtime, terminalIdentities = []) {
  return (
    Array.isArray(runtime?.ancestors) &&
    terminalIdentities.some((terminal) =>
      runtime.ancestors.some((ancestor) => sameProcess(terminal, ancestor)),
    )
  );
}

function isWindowsConsoleHelper(candidate) {
  return (
    typeof candidate?.birth === "string" &&
    candidate.birth.startsWith("win32:") &&
    typeof candidate.name === "string" &&
    WINDOWS_CONSOLE_HELPERS.has(candidate.name.trim().toLowerCase())
  );
}

// 대상 프로세스에 실행 중인 자식 프로세스가 없는 유휴 상태인지 확인한다.
function isProcessIdle(pid, processTable) {
  if (!validPid(pid) || !(processTable instanceof Map)) return false;
  const parent = processTable.get(pid);
  if (!parent) return false;
  // 콘솔 호스트 자체는 제외하되 그 아래에서 실행되는 작업은 유휴 상태로 판단하지 않는다.
  const helpers = [parent];
  const visited = new Set([pid]);
  while (helpers.length) {
    const current = helpers.pop();
    const parentStart = BigInt(current.startedAt);
    for (const candidate of processTable.values()) {
      if (
        visited.has(candidate.pid) ||
        candidate.ppid !== current.pid ||
        BigInt(candidate.startedAt) < parentStart
      )
        continue;
      if (!isWindowsConsoleHelper(candidate)) return false;
      visited.add(candidate.pid);
      helpers.push(candidate);
    }
  }
  return true;
}

module.exports = {
  readProcessTable,
  refreshProcessTable,
  processIdentity,
  sameProcess,
  ancestorIdentities,
  isProcessIdle,
  isServerWindow,
  parseLinuxStat,
  parseWindowsProcesses,
  parseMacProcesses,
};
