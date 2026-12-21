import { test } from "node:test";
import assert from "node:assert/strict";
import { shareUnchanged } from "../../src/features/studentWork/utils/stableData.ts";
import { mergeProjectSnapshot } from "../../src/features/studentWork/utils/projectSnapshot.ts";

test("only changed branches receive new references", () => {
  const previous = {
    diagnostics: [{ message: "old" }],
    terminal: [{ output: "same" }],
  };
  const next = shareUnchanged(previous, {
    diagnostics: [{ message: "new" }],
    terminal: [{ output: "same" }],
  });
  assert.equal(next.terminal, previous.terminal);
  assert.notEqual(next.diagnostics, previous.diagnostics);
  assert.equal(shareUnchanged(next, structuredClone(next)), next);
  assert.deepEqual(shareUnchanged(next, { diagnostics: [] }), {
    diagnostics: [],
  });
});
test("new event retains unchanged display branches", () => {
  const base = {
    id: "1",
    capturedAt: "2026-01-01",
    trigger: "connected",
    sources: [],
    diagnostics: [],
    projectFiles: ["a.py"],
    terminalExecutions: [],
  };
  const previous = mergeProjectSnapshot(undefined, base);
  const next = mergeProjectSnapshot(previous, {
    ...structuredClone(base),
    id: "2",
    capturedAt: "2026-01-02",
    diagnostics: [{ file: "a.py", message: "error" }],
  });
  assert.equal(next.projectFiles, previous.projectFiles);
  assert.equal(next.terminalExecutions, previous.terminalExecutions);
  assert.notEqual(next.diagnostics, previous.diagnostics);
  assert.equal(next.projectFileOrigins["a.py"], "2");
});
