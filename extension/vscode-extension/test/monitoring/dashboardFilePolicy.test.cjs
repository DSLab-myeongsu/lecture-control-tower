const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setup, waitFor } = require("../../test-support/vscodeHarness.cjs");

test("initial capture includes active source and closed error notebook but not unrelated tabs", async () => {
  const state = setup();
  const notebookUri = state.uri("/lab/error.ipynb");
  const unrelatedUri = state.uri("/lab/unrelated.py");
  const content = JSON.stringify({
    cells: Array.from({ length: 75 }, (_, index) => ({
      cell_type: "code",
      source: [`print(${index})`],
      outputs:
        index === 74
          ? [{ output_type: "error", traceback: ["ValueError"] }]
          : [],
    })),
  });
  const stat = state.vscode.workspace.fs.stat;
  state.vscode.workspace.fs.stat = async (uri) =>
    uri.path === notebookUri.path
      ? { ...(await stat(uri)), size: Buffer.byteLength(content) }
      : stat(uri);
  state.vscode.workspace.fs.readFile = async () => Buffer.from(content);
  state.vscode.window.tabGroups.all = [
    { tabs: [{ input: { uri: unrelatedUri } }] },
  ];
  state.setDiagnostics([
    [
      notebookUri,
      [
        {
          severity: 0,
          message: "error",
          range: { start: { line: 0, character: 0 } },
        },
      ],
    ],
  ]);
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.deepEqual(
    Array.from(snapshot.sources, (source) => source.file),
    ["main.py"],
  );
  assert.equal(snapshot.notebooks[0].file, "error.ipynb");
  assert.equal(snapshot.notebooks[0].totalCells, 75);
  assert.equal(snapshot.notebooks[0].cells.length, 64);
  assert.equal(
    snapshot.notebooks[0].cells.find((cell) => cell.index === 74)
      .executionSummary.success,
    false,
  );
  assert.equal(
    snapshot.notebooks[0].cells.find((cell) => cell.index === 74).outputs[0]
      .items[0].data,
    "ValueError",
  );
  await collector.dispose();
});

async function readWholeFile(collector, file) {
  let offset = 0;
  let version;
  let content = "";
  let format;
  let count = 0;
  do {
    const result = await collector.readDashboardSource({
      file,
      dashboardOffset: offset,
      ...(version ? { dashboardVersion: version } : {}),
    });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 96000);
    assert.equal(result.offset, offset);
    if (version) assert.equal(result.version, version);
    version = result.version;
    format = result.format;
    content += result.content;
    offset = result.nextOffset;
    count++;
  } while (offset !== null);
  return { content, format, count };
}

test("full source reads beyond preview size including long lines and Unicode without changing Agent limits", async () => {
  const state = setup();
  const content = '가😀\\"'.repeat(190000) + "\nlast line";
  state.setText(content);
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ aiAnalysisAllowed: true });
  const result = await readWholeFile(collector, "main.py");
  assert.ok(result.count > 1);
  assert.equal(result.content, content);
  assert.equal(
    (await collector.invokeTool("read_source_file", { file: "main.py" }))
      .truncated,
    true,
  );
  await assert.rejects(
    collector.invokeTool("read_source_file", {
      file: "main.py",
      dashboardOffset: 0,
    }),
  );
  await collector.dispose();
});

test("full open notebook keeps every cell, unsaved source and supported output", async () => {
  const state = setup();
  const cells = Array.from({ length: 70 }, (_, index) => ({
    index,
    kind: 2,
    document: {
      languageId: "python",
      version: 1,
      getText: () => "x".repeat(9000) + index,
    },
    outputs: [
      { items: [{ mime: "text/plain", data: Buffer.from("z".repeat(10000)) }] },
    ],
  }));
  state.vscode.workspace.notebookDocuments = [
    {
      uri: state.uri("/lab/open.ipynb"),
      version: 1,
      cellCount: cells.length,
      getCells: () => cells,
    },
  ];
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  const result = await readWholeFile(collector, "open.ipynb");
  assert.equal(result.format, "notebook");
  const notebook = JSON.parse(result.content);
  assert.equal(notebook.cells.length, 70);
  assert.equal(notebook.cells[69].document.source, "x".repeat(9000) + "69");
  assert.equal(notebook.cells[69].outputs[0].items[0].data.length, 10000);
  await collector.dispose();
});

test("full closed file is read once for all transport chunks and unsafe paths are rejected", async () => {
  const state = setup();
  const content = "a".repeat(1100000);
  let reads = 0;
  state.vscode.workspace.fs.readFile = async () => {
    reads++;
    return Buffer.from(content);
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  assert.equal((await readWholeFile(collector, "other.py")).content, content);
  assert.equal(reads, 1);
  await assert.rejects(
    collector.readDashboardSource({ file: ".env", dashboardOffset: 0 }),
  );
  await assert.rejects(
    collector.readDashboardSource({ file: "link.py", dashboardOffset: 0 }),
  );
  await collector.dispose();
});

test("saving a directly browsable extensionless file includes its changed editor content", async () => {
  const state = setup();
  const document = {
    ...state.doc,
    uri: state.uri("/lab/Dockerfile"),
    getText: () => "FROM python:3.12",
  };
  state.vscode.workspace.textDocuments.push(document);
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  state.events.save(document);
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.equal(snapshot.triggerFile, "Dockerfile");
  assert.equal(
    snapshot.sources.find((source) => source.file === "Dockerfile").content,
    "FROM python:3.12",
  );
  await collector.dispose();
});

test("changes to inactive files are carried as paths on the next collection event", async () => {
  const state = setup();
  let changed;
  state.vscode.workspace.onDidChangeTextDocument = (callback) => {
    changed = callback;
    return { dispose() {} };
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  await collector.acknowledge([collector.pending()[0].id]);
  changed({
    document: { uri: state.uri("/lab/other.py") },
    contentChanges: [{}],
  });
  collector.captureHelpRequest();
  await waitFor(() => collector.pending().length);
  const capture = collector.pending()[0];
  assert.ok(capture.changedFiles.some((item) => item.file === "other.py"));
  assert.ok(!capture.sources.some((item) => item.file === "other.py"));
  await collector.dispose();
});

test("a changed inactive automatically collected file is recollected within the preview budget", async () => {
  const state = setup();
  let changeDocument;
  state.vscode.workspace.onDidChangeTextDocument = (callback) => {
    changeDocument = callback;
    return { dispose() {} };
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    await collector.acknowledge([collector.pending()[0].id]);
    state.setText("print('updated')");
    state.vscode.window.activeTextEditor = undefined;
    changeDocument({ document: state.doc, contentChanges: [{}] });
    collector.captureHelpRequest();
    await waitFor(() => collector.pending().length);
    assert.equal(
      collector.pending()[0].sources.find(({ file }) => file === "main.py")
        .content,
      "print('updated')",
    );
  } finally {
    await collector.dispose();
  }
});

test("closed Notebook enforces the cell-wide text budget and one decoded-size-limited image", () => {
  const state = setup();
  const { savedNotebookPreview } = state.load("savedNotebookPreview.js");
  const image = Buffer.alloc(65536).toString("base64");
  const oversized = Buffer.alloc(65537).toString("base64");
  const preview = savedNotebookPreview(
    "lab.ipynb",
    JSON.stringify({
      cells: [
        {
          cell_type: "code",
          source: ["print(1)"],
          outputs: [
            { output_type: "stream", text: "a".repeat(6000) },
            { output_type: "stream", text: "b".repeat(6000) },
            { output_type: "display_data", data: { "image/png": oversized } },
            {
              output_type: "display_data",
              data: { "image/png": image, "image/jpeg": image },
            },
          ],
        },
      ],
    }),
    "version",
  );
  const cell = preview.cells[0];
  const items = cell.outputs.flatMap(({ items }) => items);
  assert.equal(
    items
      .filter(({ encoding }) => encoding === "utf8")
      .reduce((total, { data }) => total + data.length, 0),
    8000,
  );
  assert.equal(items.filter(({ encoding }) => encoding === "base64").length, 1);
  assert.equal(cell.outputsLimited, true);
});

test("dashboard source authorization is bound to the observed workspace root", async () => {
  const state = setup();
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    const workspaceId = collector.pending()[0].workspaceRoots[0].id;
    const result = await collector.readDashboardSource({
      file: "main.py",
      dashboardOffset: 0,
      dashboardWorkspaceRoot: workspaceId,
    });
    assert.equal(result.content, "print(1)");
    await assert.rejects(
      collector.readDashboardSource({
        file: "main.py",
        dashboardOffset: 0,
        dashboardWorkspaceRoot: "0".repeat(64),
      }),
      /Workspace changed/,
    );
  } finally {
    await collector.dispose();
  }
});

test("an incomplete notebook is retried after it is no longer active", async () => {
  const state = setup();
  const notebookUri = state.uri("/lab/retry.ipynb");
  const cells = [
    {
      index: 0,
      kind: 2,
      document: {
        uri: state.uri("/lab/cell.py"),
        languageId: "python",
        version: 1,
        getText: () => "print(1)",
      },
      outputs: [],
    },
  ];
  const notebook = {
    uri: notebookUri,
    version: 1,
    cellCount: cells.length,
    getCells: () => cells,
  };
  state.vscode.workspace.notebookDocuments = [notebook];
  state.vscode.window.activeNotebookEditor = { notebook };
  const stat = state.vscode.workspace.fs.stat;
  let failRead = true;
  state.vscode.workspace.fs.stat = async (uri) => {
    if (failRead && uri.path === notebookUri.path)
      throw Error("Temporary read failure");
    return stat(uri);
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    const failed = collector.pending()[0];
    assert.equal(failed.notebooks[0].collectionIncomplete, true);
    assert.equal(failed.notebooks[0].cells.length, 0);
    await collector.acknowledge([failed.id]);

    state.vscode.window.activeNotebookEditor = undefined;
    failRead = false;
    collector.captureHelpRequest();
    await waitFor(() => collector.pending().length);
    const recovered = collector
      .pending()[0]
      .notebooks.find(({ file }) => file === "retry.ipynb");
    assert.ok(recovered);
    assert.notEqual(recovered.collectionIncomplete, true);
    assert.equal(recovered.cells[0].document.source, "print(1)");
    await collector.acknowledge([collector.pending()[0].id]);

    collector.captureHelpRequest();
    await waitFor(() => collector.pending().length);
    assert.ok(
      !collector
        .pending()[0]
        .notebooks.some(({ file }) => file === "retry.ipynb"),
    );
  } finally {
    await collector.dispose();
  }
});

test("notebook source survives an execution-page failure without treating missing outputs as success", async () => {
  const state = setup();
  const notebookUri = state.uri("/lab/output.ipynb");
  let outputFails = false;
  const cell = {
    index: 0,
    kind: 2,
    document: {
      uri: state.uri("/lab/cell.py"),
      languageId: "python",
      version: 1,
      getText: () => "print(1)",
    },
    get outputs() {
      if (outputFails) throw Error("Output unavailable");
      return [{ items: [{ mime: "text/plain", data: Buffer.from("1") }] }];
    },
  };
  const notebook = {
    uri: notebookUri,
    version: 1,
    cellCount: 1,
    getCells: () => [cell],
  };
  state.vscode.workspace.notebookDocuments = [notebook];
  state.vscode.window.activeNotebookEditor = { notebook };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    assert.equal(
      collector.pending()[0].notebooks[0].cells[0].outputs[0].items[0].data,
      "1",
    );
    await collector.acknowledge([collector.pending()[0].id]);

    outputFails = true;
    state.events.notebookSave(notebook);
    await waitFor(() => collector.pending().length);
    const failed = collector.pending()[0];
    assert.equal(failed.notebooks[0].collectionIncomplete, true);
    assert.equal(failed.notebooks[0].cells[0].document.source, "print(1)");
    await collector.acknowledge([failed.id]);

    outputFails = false;
    state.vscode.window.activeNotebookEditor = undefined;
    collector.captureHelpRequest();
    await waitFor(() => collector.pending().length);
    const recovered = collector
      .pending()[0]
      .notebooks.find(({ file }) => file === "output.ipynb");
    assert.ok(recovered);
    assert.equal(recovered.cells[0].outputs[0].items[0].data, "1");
    assert.equal(recovered.collectionIncomplete, undefined);
  } finally {
    await collector.dispose();
  }
});

test("a closed notebook read failure is retried after its diagnostic is gone", async () => {
  const state = setup();
  const notebookUri = state.uri("/lab/retry-closed.ipynb");
  const notebookContent = JSON.stringify({
    cells: [{ cell_type: "code", source: ["print(1)"], outputs: [] }],
  });
  const stat = state.vscode.workspace.fs.stat;
  state.vscode.workspace.fs.stat = async (uri) =>
    uri.path === notebookUri.path
      ? { ...(await stat(uri)), size: Buffer.byteLength(notebookContent) }
      : stat(uri);
  let failRead = true;
  state.vscode.workspace.fs.readFile = async (uri) => {
    if (uri.path !== notebookUri.path) return Buffer.from("disk");
    if (failRead) throw Error("Temporary closed notebook read failure");
    return Buffer.from(notebookContent);
  };
  state.setDiagnostics([
    [
      notebookUri,
      [
        {
          severity: 0,
          message: "Error",
          range: { start: { line: 0, character: 0 } },
        },
      ],
    ],
  ]);
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    const initial = collector.pending()[0];
    assert.ok(
      initial.collectionIssues.some(
        ({ item, file }) =>
          item === "read_source_file" && file === "retry-closed.ipynb",
      ),
    );
    assert.ok(
      !initial.notebooks.some(({ file }) => file === "retry-closed.ipynb"),
    );
    await collector.acknowledge([initial.id]);

    // 기존 진단이 사라져도 실패한 Notebook은 수집 대상에 남아야 한다.
    failRead = false;
    state.setDiagnostics([]);
    state.events.diagnostics();
    await waitFor(() => collector.pending().length);
    const recovered = collector.pending()[0];
    assert.equal(recovered.trigger, "error_resolved");
    assert.equal(
      recovered.notebooks.find(({ file }) => file === "retry-closed.ipynb")
        ?.cells[0].document.source,
      "print(1)",
    );
    await collector.acknowledge([recovered.id]);

    collector.captureHelpRequest();
    await waitFor(() => collector.pending().length);
    assert.ok(
      !collector
        .pending()[0]
        .notebooks.some(({ file }) => file === "retry-closed.ipynb"),
    );
  } finally {
    await collector.dispose();
  }
});

test("file change revisions are scoped to a unique collector generation", async () => {
  const state = setup();
  const createCollector = state.load("workSnapshots.js").createWorkSnapshots;
  async function captureSave() {
    const collector = createCollector();
    try {
      state.events.save(state.doc);
      await waitFor(() => collector.pending().length);
      return collector.pending()[0];
    } finally {
      await collector.dispose();
    }
  }
  const first = await captureSave();
  const second = await captureSave();
  assert.match(first.collectorGenerationId, /^[a-f0-9-]{36}$/);
  assert.match(second.collectorGenerationId, /^[a-f0-9-]{36}$/);
  assert.notEqual(first.collectorGenerationId, second.collectorGenerationId);
  assert.equal(first.changedFiles[0].revision, 1);
  assert.equal(second.changedFiles[0].revision, 1);
});

test("malformed closed notebook is not collected as text and is retried after error recovery", async () => {
  const state = setup();
  const notebookUri = state.uri("/lab/malformed.ipynb");
  const validNotebook = (source) =>
    JSON.stringify({
      cells: [{ cell_type: "code", source: [source], outputs: [] }],
    });
  let content = validNotebook("print(1)");
  const originalStat = state.vscode.workspace.fs.stat;
  state.vscode.workspace.fs.stat = async (uri) => ({
    ...(await originalStat(uri)),
    ...(uri.path === notebookUri.path
      ? { size: Buffer.byteLength(content) }
      : {}),
  });
  state.vscode.workspace.fs.readFile = async () => Buffer.from(content);
  state.vscode.workspace.findFiles = async () => [state.doc.uri, notebookUri];
  state.setDiagnostics([
    [
      notebookUri,
      [
        {
          severity: 0,
          message: "existing diagnostic",
          range: { start: { line: 0, character: 0 } },
        },
      ],
    ],
  ]);
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  async function next() {
    await waitFor(() => collector.pending().length);
    const snapshot = collector.pending()[0];
    await collector.acknowledge([snapshot.id]);
    return snapshot;
  }
  try {
    await collector.initialize();
    assert.equal(
      (await next()).notebooks[0].cells[0].document.source,
      "print(1)",
    );

    content = '{"cells": [';
    state.setDiagnostics([]);
    state.events.diagnostics();
    const failed = await next();
    assert.equal(failed.trigger, "error_resolved");
    assert.ok(
      failed.collectionIssues.some(
        ({ item, file }) =>
          item === "read_source_file" && file === "malformed.ipynb",
      ),
    );
    assert.ok(!failed.sources.some(({ file }) => file === "malformed.ipynb"));
    assert.ok(!failed.notebooks.some(({ file }) => file === "malformed.ipynb"));
    await assert.rejects(
      collector.readDashboardSource({
        file: "malformed.ipynb",
        dashboardOffset: 0,
      }),
      /Invalid saved notebook/,
    );

    content = validNotebook("print(2)");
    collector.captureHelpRequest();
    const recovered = await next();
    assert.equal(
      recovered.notebooks.find(({ file }) => file === "malformed.ipynb")
        ?.cells[0].document.source,
      "print(2)",
    );

    collector.captureHelpRequest();
    assert.ok(
      !(await next()).notebooks.some(({ file }) => file === "malformed.ipynb"),
    );
  } finally {
    await collector.dispose();
  }
});

test("diagnosis listing includes empty directories and rejects files changed after the request", async () => {
  const state = setup();
  const helper = state.uri("/lab/utils/helper.py");
  const stat = state.vscode.workspace.fs.stat;
  state.vscode.workspace.findFiles = async () => [
    state.uri("/lab/main.py"),
    helper,
    state.uri("/lab/.env"),
    state.uri("/lab/link.py"),
  ];
  state.vscode.workspace.fs.stat = async (uri) =>
    ["/lab/utils", "/lab/empty"].includes(uri.path)
      ? { type: 2, size: 0, mtime: 0, ctime: 0 }
      : stat(uri);
  state.vscode.workspace.fs.readDirectory = async (uri) =>
    uri.path === "/lab"
      ? [
          ["utils", 2],
          ["empty", 2],
          [".git", 2],
          ["main.py", 1],
        ]
      : [];
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ aiAnalysisAllowed: true });
  const captureId = "a".repeat(8) + "-aaaa-aaaa-aaaa-" + "a".repeat(12);
  const listing = await collector.readDiagnosisFile(
    "find_workspace_files",
    { offset: 0 },
    undefined,
    captureId,
  );
  assert.deepEqual(Array.from(listing.files).sort(), [
    "main.py",
    "utils/helper.py",
  ]);
  assert.deepEqual(Array.from(listing.folders).sort(), ["empty", "utils"]);
  const helperContent = await collector.readDiagnosisFile(
    "read_source_file",
    {
      file: "utils/helper.py",
      dashboardOffset: 0,
      dashboardWorkspaceRoot: listing.workspaceRoots[0].id,
    },
    undefined,
    captureId,
  );
  assert.equal(helperContent.content, "disk");
  state.setText("changed after request");
  await assert.rejects(
    collector.readDiagnosisFile(
      "read_source_file",
      {
        file: "main.py",
        dashboardOffset: 0,
      },
      undefined,
      captureId,
    ),
    /File changed/,
  );
  await collector.dispose();
});

test("diagnosis reads more than 2000 workspace paths and files larger than 16 MiB without changing Agent limits", async () => {
  const state = setup();
  const files = Array.from({ length: 2003 }, (_, index) =>
    state.uri(`/lab/file-${String(index).padStart(4, "0")}.py`),
  );
  const content = Buffer.from("a".repeat(16 * 1024 * 1024 + 100));
  const originalStat = state.vscode.workspace.fs.stat;
  let searchLimit;
  state.vscode.workspace.findFiles = async (_include, _exclude, limit) => {
    searchLimit = limit;
    return limit === undefined ? files : files.slice(0, limit);
  };
  state.vscode.workspace.fs.stat = async (uri) =>
    uri.path === files[0].path
      ? { type: 1, size: content.length, mtime: 0, ctime: 0 }
      : originalStat(uri);
  state.vscode.workspace.fs.readFile = async () => content;
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ aiAnalysisAllowed: true });
  const captureId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  try {
    let offset = 0;
    let count = 0;
    do {
      const page = await collector.readDiagnosisFile(
        "find_workspace_files",
        { offset },
        undefined,
        captureId,
      );
      count += page.files.length;
      assert.equal(page.searchLimited, false);
      offset = page.nextOffset;
    } while (offset !== null);
    assert.equal(searchLimit, undefined);
    assert.equal(count, files.length);
    let readOffset = 0;
    let version;
    let totalLength = 0;
    do {
      const result = await collector.readDiagnosisFile(
        "read_source_file",
        {
          file: "file-0000.py",
          dashboardOffset: readOffset,
          ...(version ? { dashboardVersion: version } : {}),
        },
        undefined,
        captureId,
      );
      version = result.version;
      totalLength += result.content.length;
      readOffset = result.nextOffset;
    } while (readOffset !== null);
    assert.equal(totalLength, content.length);
    await assert.rejects(
      collector.invokeTool("find_workspace_files", { offset: 2020 }),
      /Invalid tool/,
    );
    await assert.rejects(
      collector.invokeTool("read_source_file", { file: "file-0000.py" }),
      /read limit/,
    );
  } finally {
    await collector.dispose();
  }
});
