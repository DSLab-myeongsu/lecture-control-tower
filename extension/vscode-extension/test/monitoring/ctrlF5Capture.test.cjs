const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setup, waitFor } = require("../../test-support/vscodeHarness.cjs");

test("Ctrl+F5 file save records code without a debug session", async (t) => {
  const state = setup(),
    collector = state
      .load("workSnapshots.js")
      .createWorkSnapshots({ aiAnalysisAllowed: true });
  t.after(() => collector.dispose());
  state.events.save(state.doc);
  await waitFor(() => collector.pending().length);
  assert.equal(collector.pending()[0].sources[0].content, "print(1)");
  assert.equal(collector.pending()[0].execution, undefined);
});
test("diagnostic changes trigger one snapshot for a new error, not routine warnings or duplicate errors", async (t) => {
  const state = setup(),
    collector = state
      .load("workSnapshots.js")
      .createWorkSnapshots({ aiAnalysisAllowed: true });
  t.after(() => collector.dispose());
  const entry = (severity) => [
    [
      state.doc.uri,
      [
        {
          severity,
          message: "missing",
          range: { start: { line: 0, character: 0 } },
        },
      ],
    ],
  ];
  state.setDiagnostics(entry(1));
  state.events.diagnostics();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(collector.pending().length, 0);
  state.setDiagnostics(entry(0));
  state.events.diagnostics();
  await waitFor(() => collector.pending().length);
  assert.equal(collector.pending()[0].trigger, "diagnostic_error");
  await collector.acknowledge([collector.pending()[0].id]);
  state.events.diagnostics();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(collector.pending().length, 0);
  state.setDiagnostics([]);
  state.events.diagnostics();
  await new Promise((resolve) => setTimeout(resolve, 20));
  state.setDiagnostics(entry(0));
  state.events.diagnostics();
  await waitFor(() => collector.pending().length);
});
test("untrusted workspace never creates a dashboard snapshot", async (t) => {
  const state = setup(),
    collector = state
      .load("workSnapshots.js")
      .createWorkSnapshots({ aiAnalysisAllowed: true });
  t.after(() => collector.dispose());
  state.vscode.workspace.isTrusted = false;
  state.events.save(state.doc);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(collector.pending().length, 0);
});
