import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cleanTerminalOutput,
  getTerminalNotice,
  getTerminalVersion,
  getTerminalView,
} from "../../src/features/studentWork/utils/terminalOutput.ts";

test("removes VS Code shell integration and window title sequences", () => {
  assert.equal(
    cleanTerminalOutput("\x1b]633;C\x07Hello World\r\n\x1b]0;[PATH]\x07"),
    "Hello World\n",
  );
});
test("removes colors, cursor controls and ordinary ESC sequences", () => {
  assert.equal(
    cleanTerminalOutput("\x1b[31mError\x1b[0m\x1b[2K\x1b[1A\x1b(B\n\t다음 줄"),
    "Error\n\t다음 줄",
  );
});
test("removes OSC hyperlinks and string-terminated controls while retaining text", () => {
  assert.equal(
    cleanTerminalOutput(
      "\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\x1bPignored\x1b\\!",
    ),
    "link!",
  );
});
test("handles split fragments, C1 controls and truncated terminal sequences", () => {
  assert.equal(
    cleanTerminalOutput(
      ["abc\x1b]63", "3;D;0\x07", "\x9b31mdef\x9b0m", "\x1b]0;incomplete"].join(
        "",
      ),
    ),
    "abcdef",
  );
});
test("retains ordinary output and preserves line boundaries", () => {
  assert.equal(
    cleanTerminalOutput(
      "$ python tmp.py\r\nHello World\n\t[PATH]\n진행 1\r진행 2",
    ),
    "$ python tmp.py\nHello World\n\t[PATH]\n진행 1\n진행 2",
  );
});

test("reconstructs incomplete PowerShell virtual environment prompt", async () => {
  const { formatTerminalExecution } =
    await import("../../src/features/studentWork/utils/terminalOutput.ts");
  assert.deepEqual(
    formatTerminalExecution({
      command: "python tmp.py",
      cwd: "c:\\test",
      shellName: "PowerShell",
      exitCode: 1,
      output: "SyntaxError\r\n(test) ",
    }),
    {
      commandLine: "(test) PS C:\\test> python tmp.py",
      output: "SyntaxError\n(test) PS C:\\test>",
    },
  );
  assert.equal(
    formatTerminalExecution({
      shellName: "bash",
      output: "(test)",
      exitCode: 0,
    }).output,
    "(test)",
  );
  assert.equal(
    formatTerminalExecution({
      shellName: "PowerShell",
      cwd: "C:\\test",
      output: "(test)",
      exitCode: null,
    }).output,
    "(test)",
  );
});

test("terminal picker uses platform-neutral numbering and preserves selection across output updates", () => {
  const older = {
    executionId: "a",
    at: "2026-12-30T01:00:00Z",
    shellName: "PowerShell",
    transcript: true,
    output: "first",
  };
  const newer = {
    executionId: "b",
    at: "2026-12-30T02:00:00Z",
    shellName: "PowerShell",
    transcript: true,
    output: "second",
  };
  assert.deepEqual(getTerminalView([newer, older], "").options, [
    { id: "a", label: "Terminal 1" },
    { id: "b", label: "Terminal 2" },
  ]);
  assert.equal(getTerminalView([older, newer], "").selectedId, "b");
  assert.deepEqual(getTerminalView([older, newer], "a").visibleRecords, [
    older,
  ]);
  const updated = { ...older, at: "2026-12-30T03:00:00Z", output: "updated" };
  const view = getTerminalView([updated, newer], "a");
  assert.deepEqual(view.visibleRecords, [updated]);
  assert.deepEqual(view.options, [
    { id: "a", label: "Terminal 1" },
    { id: "b", label: "Terminal 2" },
  ]);
  assert.equal(getTerminalView([newer], "a").selectedId, "b");
  assert.deepEqual(getTerminalView([newer], "a").options, []);
  assert.deepEqual(getTerminalView([], "a").visibleRecords, []);
  const legacy = [
    { ...older, transcript: false },
    { ...newer, transcript: false },
  ];
  assert.deepEqual(getTerminalView(legacy, "a").visibleRecords, legacy);
  assert.deepEqual(getTerminalView(legacy, "a").options, []);
});

test("mixed shells have consecutive option numbers without changing original shell metadata", () => {
  const records = [
    { executionId: "zsh-id", shellName: "zsh", at: "2026-12-30T01:00:00Z", transcript: true, output: "mac" },
    { executionId: "ps-id", shellName: "PowerShell", at: "2026-12-30T02:00:00Z", transcript: true, output: "windows" },
    { executionId: "bash-id", shellName: "bash", at: "2026-12-30T03:00:00Z", transcript: true, output: "linux" },
  ];
  const view = getTerminalView(records, "ps-id");
  assert.deepEqual(view.options, [
    { id: "bash-id", label: "Terminal 1" },
    { id: "ps-id", label: "Terminal 2" },
    { id: "zsh-id", label: "Terminal 3" },
  ]);
  assert.deepEqual(view.visibleRecords, [records[1]]);
  assert.equal(view.visibleRecords[0].shellName, "PowerShell");
  assert.deepEqual(getTerminalView(records.filter(({ executionId }) => executionId !== "ps-id"), "ps-id").options, [
    { id: "bash-id", label: "Terminal 1" },
    { id: "zsh-id", label: "Terminal 2" },
  ]);
});

const initialRecords = [
  { executionId: "a", shellName: "bash", command: "", exitCode: 0, output: "hello" },
  { executionId: "b", shellName: "pwsh", command: "", exitCode: 0, output: "" },
];
const initialVersion = getTerminalVersion(initialRecords);

function notice(overrides = {}) {
  const records = overrides.records ?? initialRecords;
  const version = getTerminalVersion(records);
  return getTerminalNotice({
    records,
    coverage: "integrated",
    live: true,
    visible: false,
    hasViewed: false,
    version,
    seenVersion: version,
    ...overrides,
  });
}

test("initial live workbench indicates captured terminal output without claiming a change", () => {
  assert.equal(notice(), "output");
  assert.equal(notice({ coverage: "partial" }), "output");
  assert.equal(notice({ records: [], coverage: "none" }), "empty");
  assert.equal(notice({ records: [], coverage: "integrated" }), "empty");
  assert.equal(notice({ records: [], coverage: "partial" }), "unknown");
  assert.equal(notice({ records: [], coverage: "unknown" }), "unknown");
  const controlOnly = [{ executionId: "a", output: "\x1b[31m \r\n\x1b[0m" }];
  assert.equal(notice({ records: controlOnly }), "empty");
});

test("unknown terminal status persists until resolved and clears immediately once collected", () => {
  // 터미널 탭이 열려 있거나 이미 조회한 상태에서도 확인 불가 상태는 해소 전까지 계속 표시된다.
  assert.equal(
    notice({ records: [], coverage: "partial", visible: true, hasViewed: true }),
    "unknown",
  );
  assert.equal(
    notice({ records: [], coverage: "unknown", visible: false, hasViewed: true }),
    "unknown",
  );
  assert.equal(
    notice({
      records: [],
      coverage: "partial",
      visible: false,
      hasViewed: true,
      seenVersion: initialVersion,
    }),
    "unknown",
  );
  // 정상적으로 터미널 정보가 수집되면 즉시 확인 불가 표시를 해제한다.
  assert.equal(
    notice({ records: [], coverage: "integrated", visible: true, hasViewed: true }),
    null,
  );
  assert.equal(
    notice({ records: [], coverage: "none", visible: false, hasViewed: true }),
    null,
  );
  assert.equal(
    notice({ records: [], coverage: "integrated", visible: false, hasViewed: false }),
    "empty",
  );
  assert.equal(
    notice({ records: initialRecords, coverage: "partial", visible: true, hasViewed: true }),
    null,
  );
  assert.equal(
    notice({
      records: initialRecords,
      coverage: "integrated",
      visible: false,
      hasViewed: true,
      seenVersion: getTerminalVersion([]),
    }),
    "changed",
  );
  assert.equal(
    notice({ records: [], coverage: "partial", live: false }),
    null,
  );
});

test("later changes supersede initial badge, clear when viewed and reappear after closing", () => {
  const updated = [{ ...initialRecords[0], output: "new output" }, initialRecords[1]];
  const updatedVersion = getTerminalVersion(updated);
  assert.equal(notice({ records: updated, seenVersion: initialVersion }), "changed");
  assert.equal(notice({ records: updated, seenVersion: initialVersion, visible: true }), null);
  assert.equal(notice({ records: updated, seenVersion: updatedVersion, hasViewed: true }), null);
  const cleared = [];
  assert.equal(notice({ records: cleared, seenVersion: updatedVersion, hasViewed: true }), "changed");
  assert.equal(notice({ live: false }), null);
  assert.equal(notice({ live: false, records: updated, seenVersion: initialVersion }), null);
});

test("terminal version ignores activity-time and record-order differences but detects content changes", () => {
  assert.equal(getTerminalVersion([
    { ...initialRecords[1], at: "2026-12-30T02:00:00Z" },
    { ...initialRecords[0], at: "2026-12-30T03:00:00Z" },
  ]), initialVersion);
  for (const patch of [{ output: "new" }, { command: "ls" }, { exitCode: 1 }, { shellName: "zsh" }]) {
    assert.notEqual(getTerminalVersion([{ ...initialRecords[0], ...patch }, initialRecords[1]]), initialVersion);
  }
  assert.notEqual(getTerminalVersion([initialRecords[0]]), initialVersion);
  assert.notEqual(getTerminalVersion([...initialRecords, { executionId: "c", output: "" }]), initialVersion);
});
