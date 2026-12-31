const assert = require("node:assert/strict");
const { test } = require("node:test");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const {
  parseLinuxStat,
  parseWindowsProcesses,
  parseMacProcesses,
  ancestorIdentities,
  processIdentity,
  readProcessTable,
  isProcessIdle,
  isServerWindow,
} = require("../../src/network/processIdentity");
const {
  writeLocalServerRuntime,
  clearLocalServerRuntimeForLauncher,
  readLocalServerRuntime,
  registerWindow,
  listEligibleWindows,
} = require("../../src/network/developmentWorkspace");
const { randomUUID } = require("node:crypto");

function processEntry(pid, ppid, startedAt) {
  return {
    pid,
    ppid,
    startedAt: String(startedAt),
    birth: "boot:" + startedAt,
  };
}
const table = (...entries) =>
  new Map(entries.map((entry) => [entry.pid, entry]));

test("Linux stat extracts the exact start tick even when comm contains spaces and parentheses", () => {
  const fields = ["S", "12", ...Array(17).fill("0"), "3987", "0"];
  assert.deepEqual(
    parseLinuxStat("57 (a shell (nested)) " + fields.join(" "), "boot"),
    processEntry(57, 12, 3987),
  );
  fields[0] = "Z";
  assert.equal(parseLinuxStat("57 (shell) " + fields.join(" "), "boot"), null);
});

test("Windows CIM preserves precision of process creation time", () => {
  const entries = parseWindowsProcesses(
    "42,12,638973945622345678\r\n12,1,638973940000000001\r\n",
  );
  assert.equal(entries[0].birth, "win32:638973945622345678");
  assert.equal(entries[0].ppid, 12);
  assert.equal(entries[1].pid, 12);
});

test("macOS ps parses PID, parent PID and process start time", () => {
  const entries = parseMacProcesses(
    "  42  12 Tue Dec 29 14:30:00 2026\n  12   1 Tue Dec 29 14:00:00 2026\n",
  );
  assert.equal(entries[0].pid, 42);
  assert.equal(entries[0].ppid, 12);
  assert.ok(BigInt(entries[0].startedAt) > BigInt(entries[1].startedAt));
});

test("process ancestry reaches the integrated terminal through npm, watcher and shell", () => {
  const terminal = processEntry(3, 1, 10);
  const ancestry = ancestorIdentities(
    8,
    table(
      processEntry(8, 7, 50),
      processEntry(7, 6, 40),
      processEntry(6, 3, 20),
      terminal,
      processEntry(1, 0, 1),
    ),
  );
  assert.deepEqual(
    ancestry.map(({ pid }) => pid),
    [7, 6, 3, 1],
  );
  assert.equal(
    isServerWindow({ ancestors: ancestry }, [processIdentity(terminal)]),
    true,
  );
  assert.equal(
    isServerWindow({ ancestors: ancestry }, [
      processIdentity(processEntry(3, 1, 60)),
    ]),
    false,
  );
  assert.equal(
    isServerWindow({ ancestors: ancestry }, [
      processIdentity(processEntry(9, 1, 12)),
    ]),
    false,
  );
  assert.equal(isServerWindow({ ancestors: ancestry }, []), false);
});

test("a reused parent PID cannot connect an older process to an unrelated shell", () => {
  const ancestry = ancestorIdentities(
    8,
    table(
      processEntry(8, 7, 50),
      processEntry(7, 3, 40),
      processEntry(3, 1, 60),
    ),
  );
  assert.deepEqual(
    ancestry.map(({ pid }) => pid),
    [7],
  );
});

test("a stale runtime marker and registry entry cannot survive PID reuse; cleanup cannot remove a new run", (t) => {
  const home = mkdtempSync(join(tmpdir(), "lct-process-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const projectRoot = resolve(__dirname, "../../../..");
  const initial = table(processEntry(42, 12, 20), processEntry(12, 1, 10));
  const reused = table(processEntry(42, 12, 30), processEntry(12, 1, 25));
  const oldRunId = randomUUID();
  const cleanup = writeLocalServerRuntime(
    { projectRoot, pid: 42, runId: oldRunId },
    home,
    { processTable: initial },
  );
  const hostId = randomUUID();
  registerWindow(hostId, [], { home, pid: 12, processTable: initial });
  assert.equal(
    readLocalServerRuntime(home, {
      checkPid: () => true,
      processTable: initial,
    }).runId,
    oldRunId,
  );
  assert.equal(
    readLocalServerRuntime(home, {
      checkPid: () => true,
      processTable: reused,
    }),
    null,
  );
  assert.deepEqual(
    listEligibleWindows({
      home,
      runtime: null,
      checkPid: () => true,
      processTable: reused,
    }),
    [],
  );
  const newRunId = randomUUID();
  const cleanupNewRun = writeLocalServerRuntime(
    { projectRoot, pid: 42, runId: newRunId },
    home,
    { processTable: reused },
  );
  cleanup();
  assert.equal(
    readLocalServerRuntime(home, { checkPid: () => true, processTable: reused })
      .runId,
    newRunId,
  );
  cleanupNewRun();
  assert.equal(
    readLocalServerRuntime(home, {
      checkPid: () => true,
      processTable: reused,
    }),
    null,
  );
});

test("native process inspection identifies a real child and its parent", async (t) => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  t.after(() => child.kill());
  await once(child, "spawn");
  const processes = readProcessTable({ fresh: true });
  const childIdentity = processIdentity(processes.get(child.pid));
  assert.ok(childIdentity);
  assert.ok(
    ancestorIdentities(child.pid, processes).some(
      (identity) => identity.pid === process.pid,
    ),
  );
});

test("managed launcher cleans the current watcher run only when its process identity matches", (t) => {
  const home = mkdtempSync(join(tmpdir(), "lct-launcher-cleanup-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const projectRoot = resolve(__dirname, "../../../..");
  const launcher = processEntry(12, 1, 10);
  const processes = table(processEntry(42, 12, 20), launcher);
  const runId = randomUUID();
  writeLocalServerRuntime({ projectRoot, pid: 42, runId }, home, {
    processTable: processes,
  });
  assert.equal(
    clearLocalServerRuntimeForLauncher({ pid: 12, birth: "reused" }, home),
    false,
  );
  assert.equal(
    readLocalServerRuntime(home, {
      checkPid: () => true,
      processTable: processes,
    }).runId,
    runId,
  );
  assert.equal(
    clearLocalServerRuntimeForLauncher(processIdentity(launcher), home),
    true,
  );
  assert.equal(
    readLocalServerRuntime(home, {
      checkPid: () => true,
      processTable: processes,
    }),
    null,
  );
});

test("isProcessIdle detects idle shells, active child processes, PID reuse, and missing entries safely", () => {
  const table = new Map([
    [100, { pid: 100, ppid: 50, startedAt: "1000", birth: "win32:1000" }],
    [200, { pid: 200, ppid: 50, startedAt: "1000", birth: "win32:1000" }],
    [201, { pid: 201, ppid: 200, startedAt: "2000", birth: "win32:2000" }],
    // PID 재사용으로 부모보다 먼저 시작된 과거 프로세스는 자식으로 취급하지 않는다.
    [300, { pid: 300, ppid: 50, startedAt: "5000", birth: "win32:5000" }],
    [301, { pid: 301, ppid: 300, startedAt: "4000", birth: "win32:4000" }],
  ]);
  assert.equal(isProcessIdle(100, table), true);
  assert.equal(isProcessIdle(200, table), false);
  assert.equal(isProcessIdle(300, table), true);
  assert.equal(isProcessIdle(999, table), false);
  assert.equal(isProcessIdle(100, new Map()), false);
});

test("isProcessIdle ignores Windows console host helpers while still detecting real child processes", () => {
  const entries = parseWindowsProcesses(
    [
      "100,50,638973940000000000,powershell.exe",
      "101,100,638973940000000100,conhost.exe",
      "102,100,638973940000000200,OpenConsole.exe",
      "200,50,638973940000000000,pwsh.exe",
      "201,200,638973940000000100,conhost.exe",
      "202,200,638973940000000300,python.exe",
    ].join("\r\n"),
  );
  const processTable = new Map(entries.map((item) => [item.pid, item]));
  assert.equal(processTable.get(101).name, "conhost.exe");
  assert.equal(isProcessIdle(100, processTable), true);
  assert.equal(isProcessIdle(200, processTable), false);
});

test("isProcessIdle detects work below a console helper", () => {
  const entries = parseWindowsProcesses([
    "100,50,1000,powershell.exe",
    "101,100,1001,conhost.exe",
    "102,101,1002,python.exe",
  ].join("\n"));
  assert.equal(isProcessIdle(100, new Map(entries.map((entry) => [entry.pid, entry]))), false);
});
