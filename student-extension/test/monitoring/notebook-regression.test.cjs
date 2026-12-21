const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setup, waitFor } = require("../../test-support/vscodeHarness.cjs");

function notebookFixture(state, items) {
  const cell = {
    index: 0,
    kind: 2,
    document: {
      uri: state.uri("/lab/cell.py"),
      languageId: "python",
      getText: () => "print(42)",
    },
    executionSummary: { success: false, executionOrder: 1 },
    outputs: [{ items }],
  };
  const notebook = {
    uri: state.uri("/lab/lab.ipynb"),
    notebookType: "jupyter-notebook",
    cellCount: 1,
    getCells: () => [cell],
  };
  state.vscode.workspace.notebookDocuments = [notebook];
  state.vscode.window.activeNotebookEditor = { notebook };
  return { cell, notebook };
}
test("notebook output is UTF-8; literal Base64-looking text and masked secrets remain text", async () => {
  const state = setup();
  notebookFixture(state, [
    {
      mime: "application/vnd.code.notebook.stdout",
      data: Buffer.from("한글 출력\nTENUIG5vdGVib29rIHRlc3QK\n"),
    },
    {
      mime: "application/x.notebook.stream.stderr",
      data: Buffer.from("password=example-secret\n"),
    },
  ]);
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  const outputs = (
    await collector.invoke("get_notebook_execution", { file: "lab.ipynb" })
  ).cells[0].outputs[0].items;
  assert.equal(outputs[0].encoding, "utf8");
  assert.equal(outputs[0].data, "한글 출력\nTENUIG5vdGVib29rIHRlc3QK\n");
  assert.equal(outputs[1].data, "[REDACTED]\n");
  collector.dispose();
});
test("notebook error snapshot shows cell source and output without starting kernel or Python", async () => {
  const state = setup();
  const { cell, notebook } = notebookFixture(state, [
    {
      mime: "application/vnd.code.notebook.error",
      data: Buffer.from('{"name":"ValueError"}'),
    },
  ]);
  state.vscode.extensions.getExtension = () =>
    assert.fail("no extension activation");
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ aiAnalysisAllowed: true });
  state.events.notebookChange({
    notebook,
    cellChanges: [{ cell, outputs: cell.outputs }],
  });
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.equal(snapshot.trigger, "notebook_error");
  assert.equal(snapshot.notebooks[0].cells[0].document.source, "print(42)");
  assert.equal(snapshot.notebooks[0].cells[0].executionSummary.success, false);
  assert.equal(
    snapshot.notebooks[0].cells[0].outputs[0].items[0].encoding,
    "utf8",
  );
  collector.acknowledge([snapshot.id]);
  state.events.notebookChange({
    notebook,
    cellChanges: [{ cell, executionSummary: cell.executionSummary }],
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(collector.pending().length, 0);
  await collector.dispose();
});

test("dashboard preserves error output when ordinary outputs exhaust the first four slots", async () => {
  const state = setup();
  const { cell } = notebookFixture(state, []);
  cell.outputs = Array.from({ length: 4 }, () => ({
    items: [{ mime: "text/plain", data: Buffer.from("x".repeat(8000)) }],
  }));
  cell.outputs.push({
    items: [
      {
        mime: "application/vnd.code.notebook.error",
        data: Buffer.from("late ValueError"),
      },
    ],
  });
  const evidence = state.load("officialEvidence.js").createOfficialEvidence();
  const result = await evidence.invoke(
    "get_notebook_execution",
    { file: "lab.ipynb" },
    undefined,
    { dashboard: true },
  );
  assert.equal(result.cells[0].outputs[0].items[0].data, "late ValueError");
  evidence.dispose();
});

test("repeated notebook error after output clear without execution identifiers is captured", async () => {
  const state = setup();
  const { cell, notebook } = notebookFixture(state, [
    {
      mime: "application/vnd.code.notebook.error",
      data: Buffer.from("ValueError"),
    },
  ]);
  cell.executionSummary = { success: false };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  state.events.notebookChange({
    notebook,
    cellChanges: [{ cell, outputs: cell.outputs }],
  });
  await waitFor(() => collector.pending().length);
  collector.acknowledge([collector.pending()[0].id]);
  state.events.notebookChange({
    notebook,
    cellChanges: [{ cell, outputs: [] }],
  });
  state.events.notebookChange({
    notebook,
    cellChanges: [{ cell, outputs: cell.outputs }],
  });
  await waitFor(() => collector.pending().length);
  assert.equal(collector.pending()[0].trigger, "notebook_error");
  await collector.dispose();
});
