const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setup, waitFor } = require("../../test-support/vscodeHarness.cjs");

test("workspace tree lists verified paths only, excludes sensitive/generated files and never reads file bytes", async () => {
  const state = setup();
  state.vscode.workspace.findFiles = async () =>
    [
      "main.py",
      "other.py",
      ".env",
      "link.py",
      "node_modules/pkg.js",
      "server/data/log.json",
    ].map((file) => state.uri("/lab/" + file));
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  const result = await collector.invoke("find_workspace_files", {});
  assert.deepEqual(Array.from(result.files), ["main.py", "other.py"]);
  assert.equal(state.reads(), 0);
  collector.dispose();
});
test("only explicitly requested closed source is read", async () => {
  const state = setup();
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  assert.equal(
    (await collector.invoke("read_source_file", { file: "other.py" })).content,
    "disk",
  );
  assert.equal(state.reads(), 1);
  await assert.rejects(
    collector.invoke("read_source_file", { file: "../../other.py" }),
  );
  await assert.rejects(collector.invoke("read_source_file", { file: ".env" }));
  assert.equal(state.reads(), 1);
  collector.dispose();
});

test("dashboard reads a long source from the first through the last line", async () => {
  const state = setup();
  const fullSource = Array.from(
    { length: 1000 },
    (_, index) => `print(${index}) # ${"x".repeat(30)}`,
  ).join("\n");
  state.setText(fullSource);
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  const result = await collector.invoke(
    "read_source_file",
    { file: "main.py", startLine: 500, lineCount: 200 },
    undefined,
    { dashboard: true },
  );
  assert.equal(result.content, fullSource);
  assert.equal(result.startLine, 1);
  assert.equal(result.truncated, false);
  collector.dispose();
});

test("dashboard lists closed nested and extensionless files without reading their contents", async () => {
  const state = setup();
  state.vscode.workspace.asRelativePath = (target) =>
    target.path.replace(/^\/lab/, "lab");
  state.vscode.workspace.findFiles = async () =>
    ["main.py", "src/other.py", "Dockerfile", ".gitignore", ".env"].map(
      (file) => state.uri("/lab/" + file),
    );
  const originalStat = state.vscode.workspace.fs.stat;
  state.vscode.workspace.fs.stat = async (target) =>
    target.path === "/lab/src" ? { type: 2 } : originalStat(target);
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  state.events.save(state.doc);
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.deepEqual(
    Array.from(snapshot.sources, (item) => item.file),
    ["lab/main.py"],
  );
  assert.deepEqual(Array.from(snapshot.projectFiles).sort(), [
    "lab/.gitignore",
    "lab/Dockerfile",
    "lab/main.py",
    "lab/src/other.py",
  ]);
  assert.equal(state.reads(), 0);
  await collector.dispose();
});

test("dashboard preserves error vicinity in oversized open source", async () => {
  const state = setup();
  state.setText(
    Array.from(
      { length: 15000 },
      (_, index) => `${index} ${"x".repeat(100)}`,
    ).join("\n"),
  );
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  const result = await collector.invoke(
    "read_source_file",
    { file: "main.py", startLine: 12000, lineCount: 200 },
    undefined,
    { dashboard: true },
  );
  assert.equal(result.startLine, 12000);
  assert.equal(result.truncated, true);
  assert.ok(result.content.startsWith("11999 "));
  collector.dispose();
});

test("dashboard rejects closed source modified after trigger", async () => {
  const state = setup();
  const originalStat = state.vscode.workspace.fs.stat;
  state.vscode.workspace.fs.stat = async (target) => ({
    ...(await originalStat(target)),
    mtime: 200,
  });
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  await assert.rejects(
    collector.invoke("read_source_file", { file: "other.py" }, undefined, {
      dashboard: true,
      capturedBefore: 100,
    }),
    /after snapshot trigger/,
  );
  assert.equal(state.reads(), 0);
  collector.dispose();
});

test("dashboard rejects closed source without reliable event timestamps", async () => {
  const state = setup();
  const originalStat = state.vscode.workspace.fs.stat;
  state.vscode.workspace.fs.stat = async (target) => ({
    ...(await originalStat(target)),
    mtime: undefined,
  });
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  await assert.rejects(
    collector.invoke("read_source_file", { file: "other.py" }, undefined, {
      dashboard: true,
      capturedBefore: 100,
    }),
    /timestamps unavailable/,
  );
  assert.equal(state.reads(), 0);
  collector.dispose();
});

test("dashboard search has no path count limit and excludes protected paths", async () => {
  const state = setup();
  state.vscode.workspace.createFileSystemWatcher = () => ({ dispose() {} });
  let searches = 0;
  state.vscode.workspace.findFiles = async (_include, _exclude, limit) => {
    searches++;
    assert.equal(limit, undefined);
    return [
      state.doc.uri,
      ...Array.from({ length: 2500 }, (_, index) =>
        state.uri(`/lab/token-${index}.txt`),
      ),
    ];
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    const first = collector.pending()[0];
    assert.deepEqual(Array.from(first.projectFiles), ["main.py"]);
    assert.equal(first.projectTruncated, false);
    await collector.acknowledge([first.id]);

    state.events.save(state.doc);
    await waitFor(() => collector.pending().length);
    assert.equal(collector.pending()[0].projectTruncated, false);
    assert.equal(collector.pending()[0].projectUnchanged, true);
    assert.equal(collector.pending()[0].projectFiles.length, 0);
    assert.equal(searches, 1);
  } finally {
    await collector.dispose();
  }
});

test("an unsaturated raw search remains complete after filtering excluded paths", async () => {
  const state = setup();
  state.vscode.workspace.findFiles = async () => [
    state.doc.uri,
    state.uri("/lab/token.txt"),
  ];
  const evidence = state.load("officialEvidence.js").createOfficialEvidence();
  try {
    const result = await evidence.invoke(
      "find_workspace_files",
      {},
      undefined,
      {
        dashboard: true,
      },
    );
    assert.deepEqual(Array.from(result.files), ["main.py"]);
    assert.equal(result.searchLimited, false);
  } finally {
    evidence.dispose();
  }
});
