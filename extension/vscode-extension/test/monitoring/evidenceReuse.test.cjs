const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setup, waitFor } = require("../../test-support/vscodeHarness.cjs");

test("each live source tool call observes current text; transient read failures are not cached", async () => {
  const state = setup(),
    collector = state.load("officialEvidence.js").createOfficialEvidence();
  let reads = 0;
  state.doc.getText = () => {
    if (++reads === 1) throw Error("not ready");
    return `print(${reads})`;
  };
  await assert.rejects(
    collector.invoke("read_source_file", { file: "main.py" }),
    /not ready/,
  );
  assert.equal(
    (await collector.invoke("read_source_file", { file: "main.py" })).content,
    "print(2)",
  );
  assert.equal(
    (await collector.invoke("read_source_file", { file: "main.py" })).content,
    "print(3)",
  );
  collector.dispose();
});
test("diagnostic trigger shares the queried result with dashboard; no eager environment or extension collection", async () => {
  const state = setup();
  let diagnosticReads = 0;
  state.vscode.languages.getDiagnostics = () => {
    diagnosticReads++;
    return [
      [
        state.doc.uri,
        [
          {
            severity: 0,
            message: "missing",
            range: { start: { line: 0, character: 0 } },
          },
        ],
      ],
    ];
  };
  Object.defineProperty(state.vscode.extensions, "all", {
    get() {
      assert.fail("dashboard must not read extensions");
    },
  });
  state.vscode.workspace.getConfiguration = () =>
    assert.fail("dashboard must not read configuration");
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ aiAnalysisAllowed: true });
  state.events.diagnostics();
  await waitFor(() => collector.pending().length);
  assert.equal(diagnosticReads, 1);
  await collector.dispose();
});

test("dashboard source cache reuses unchanged version but never affects live reads", async () => {
  const state = setup(),
    collector = state.load("officialEvidence.js").createOfficialEvidence();
  state.doc.version = 1;
  let reads = 0;
  state.doc.getText = () => `print(${++reads})`;
  const args = { file: "main.py" },
    dashboard = { dashboard: true };
  const readDashboard = () =>
    collector.invoke("read_source_file", args, undefined, dashboard);
  assert.equal((await readDashboard()).content, "print(1)");
  assert.equal((await readDashboard()).content, "print(1)");
  assert.equal(
    (await collector.invoke("read_source_file", args)).content,
    "print(2)",
  );
  state.doc.version++;
  assert.equal((await readDashboard()).content, "print(3)");
  collector.dispose();
});

test("new error after first 100 is detected and included; changed URI is queried alone", async () => {
  const state = setup();
  const first = state.doc.uri,
    second = state.uri("/lab/other.py");
  const error = (index) => ({
    severity: 0,
    message: `error-${index}`,
    range: { start: { line: index, character: 0 } },
  });
  const rows = new Map([
    [first.toString(), Array.from({ length: 100 }, (_, index) => error(index))],
  ]);
  let fullReads = 0,
    changedReads = 0;
  state.vscode.languages.getDiagnostics = (uri) => {
    if (uri) {
      changedReads++;
      return rows.get(uri.toString()) ?? [];
    }
    fullReads++;
    return [[first, rows.get(first.toString()) ?? []]];
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  state.events.diagnostics({ uris: [first] });
  await waitFor(() => collector.pending().length);
  collector.acknowledge([collector.pending()[0].id]);
  rows.set(second.toString(), [error(101)]);
  state.events.diagnostics({ uris: [second] });
  await waitFor(() => collector.pending().length);
  assert.equal(fullReads, 1);
  assert.equal(changedReads, 1);
  assert.equal(collector.pending()[0].triggerFile, "other.py");
  assert.ok(
    collector
      .pending()[0]
      .diagnostics.some((item) => item.message === "error-101"),
  );
  assert.equal(collector.pendingSummary().diagnostics.counts.errors, 101);
  collector.acknowledge([collector.pending()[0].id]);
  rows.delete(second.toString());
  state.events.diagnostics({ uris: [second] });
  await waitFor(
    () => collector.pendingSummary().diagnostics.counts.errors === 100,
  );
  assert.equal(collector.pending().length, 0);
  await collector.dispose();
});

test("dashboard file tree is reused and invalidated; live search stays fresh", async () => {
  const state = setup();
  let searches = 0,
    onCreate;
  state.vscode.workspace.findFiles = async () => {
    searches++;
    return [state.doc.uri];
  };
  state.vscode.workspace.createFileSystemWatcher = () => ({
    onDidCreate(callback) {
      onCreate = callback;
      return { dispose() {} };
    },
    onDidDelete() {
      return { dispose() {} };
    },
    dispose() {},
  });
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  const readDashboard = () =>
    collector.invoke("find_workspace_files", {}, undefined, {
      dashboard: true,
    });
  await readDashboard();
  await readDashboard();
  assert.equal(searches, 1);
  await collector.invoke("find_workspace_files", {});
  assert.equal(searches, 2);
  onCreate(state.uri("/lab/new.py"));
  await readDashboard();
  assert.equal(searches, 3);
  collector.dispose();
});

test("closed dashboard source cache respects metadata and keeps Agent reads live", async () => {
  const state = setup();
  let modifiedAt = 100;
  const originalStat = state.vscode.workspace.fs.stat;
  state.vscode.workspace.fs.stat = async (uri) => ({
    ...(await originalStat(uri)),
    mtime: modifiedAt,
    ctime: modifiedAt,
  });
  state.vscode.workspace.createFileSystemWatcher = () => ({
    onDidCreate() {
      return { dispose() {} };
    },
    onDidDelete() {
      return { dispose() {} };
    },
    onDidChange() {
      return { dispose() {} };
    },
    dispose() {},
  });
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  const args = { file: "other.py" };
  const readDashboard = () =>
    collector.invoke("read_source_file", args, undefined, {
      dashboard: true,
      capturedBefore: 150,
    });
  await readDashboard();
  await readDashboard();
  assert.equal(state.reads(), 4);
  await collector.invoke("read_source_file", args);
  assert.equal(state.reads(), 5);
  modifiedAt = 200;
  await assert.rejects(readDashboard(), /after snapshot trigger/);
  await collector.invoke("read_source_file", args, undefined, {
    dashboard: true,
    capturedBefore: 250,
  });
  assert.equal(state.reads(), 7);
  collector.dispose();
});

test("structure changes invalidate only affected closed source cache entries", async () => {
  const state = setup();
  const originalStat = state.vscode.workspace.fs.stat;
  state.vscode.workspace.fs.stat = async (uri) => ({
    ...(await originalStat(uri)),
    mtime: 100,
    ctime: 100,
  });
  let onCreate;
  state.vscode.workspace.createFileSystemWatcher = () => ({
    onDidCreate(callback) {
      onCreate = callback;
      return { dispose() {} };
    },
    onDidDelete() {
      return { dispose() {} };
    },
    onDidChange() {
      return { dispose() {} };
    },
    dispose() {},
  });
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  const read = () =>
    collector.invoke("read_source_file", { file: "other.py" }, undefined, {
      dashboard: true,
    });
  await read();
  const initialReads = state.reads();
  onCreate(state.uri("/lab/unrelated.py"));
  await read();
  assert.equal(state.reads(), initialReads);
  onCreate(state.uri("/lab/other.py"));
  await read();
  assert.equal(state.reads(), initialReads + 1);
  collector.dispose();
});
