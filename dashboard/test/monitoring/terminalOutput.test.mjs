import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanTerminalOutput } from "../../src/features/studentWork/utils/terminalOutput.ts";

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
