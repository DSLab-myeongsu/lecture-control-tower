const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setup, waitFor } = require("../../test-support/vscodeHarness.cjs");

test("initial connection creates exactly one normal text snapshot without a save", async () => {
  const state = setup();
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.equal(snapshot.trigger, "connected");
  assert.equal(snapshot.hasError, false);
  assert.equal(snapshot.sources[0].content, "print(1)");
  collector.acknowledge([snapshot.id]);
  await collector.initialize();
  assert.equal(collector.pending().length, 0);
  await collector.dispose();
});

test("initial connection includes existing diagnostics in one snapshot", async () => {
  const state = setup();
  state.setDiagnostics([
    [
      state.doc.uri,
      [
        {
          severity: 0,
          message: "initial error",
          range: { start: { line: 0, character: 0 } },
        },
      ],
    ],
  ]);
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.equal(snapshot.trigger, "connected");
  assert.equal(snapshot.hasError, true);
  assert.equal(snapshot.diagnostics[0].message, "initial error");
  collector.acknowledge([snapshot.id]);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(collector.pending().length, 0);
  await collector.dispose();
});

test("pending saves are retained, error takes priority, and event-time source survives a later edit", async () => {
  const state = setup();
  state.doc.version = 1;
  let allowScan;
  let scanCount = 0;
  let concurrentScans = 0;
  let maxConcurrentScans = 0;
  state.vscode.workspace.findFiles = async () => {
    scanCount++;
    concurrentScans++;
    maxConcurrentScans = Math.max(maxConcurrentScans, concurrentScans);
    if (scanCount === 1)
      await new Promise((resolve) => {
        allowScan = resolve;
      });
    concurrentScans--;
    return [state.doc.uri];
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  state.events.save(state.doc);
  await waitFor(() => allowScan);
  state.setText("print(2)");
  state.doc.version++;
  state.events.save(state.doc);
  state.setText("print(3)");
  state.doc.version++;
  state.events.save(state.doc);
  state.setDiagnostics([
    [
      state.doc.uri,
      [
        {
          severity: 0,
          message: "new error",
          range: { start: { line: 0, character: 0 } },
        },
      ],
    ],
  ]);
  state.events.diagnostics();
  await waitFor(
    () => collector.pendingSummary()?.diagnostics.counts.errors === 1,
  );
  allowScan();
  const snapshots = [];
  for (let index = 0; index < 4; index++) {
    await waitFor(() => collector.pending().length);
    const snapshot = collector.pending()[0];
    snapshots.push(snapshot);
    collector.acknowledge([snapshot.id]);
  }
  assert.deepEqual(
    snapshots.map((snapshot) => snapshot.trigger),
    ["file_saved", "diagnostic_error", "file_saved", "file_saved"],
  );
  assert.equal(snapshots[0].sources[0].content, "print(1)");
  assert.equal(snapshots[0].collectionStatus, "partial");
  assert.ok(
    !snapshots[0].collectionIssues.some(
      (issue) => issue.reason === "changed_after_event",
    ),
  );
  assert.equal(snapshots[2].sources[0].content, "print(2)");
  assert.equal(snapshots[3].sources[0].content, "print(3)");
  assert.equal(maxConcurrentScans, 1);
  assert.ok(scanCount <= 4);
  await collector.dispose();
});

test("first connection includes an already-open notebook even without a save", async () => {
  const state = setup();
  const notebook = {
    uri: state.uri("/lab/lab.ipynb"),
    cellCount: 1,
    version: 1,
    getCells: () => [
      {
        index: 0,
        kind: 2,
        document: {
          uri: state.uri("/lab/cell.py"),
          languageId: "python",
          getText: () => "print(42)",
        },
        executionSummary: { success: true },
        outputs: [{ items: [{ mime: "text/plain", data: Buffer.from("42") }] }],
      },
    ],
  };
  state.vscode.workspace.notebookDocuments = [notebook];
  state.vscode.window.activeNotebookEditor = { notebook };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.equal(snapshot.trigger, "connected");
  assert.equal(snapshot.notebooks[0].cells[0].document.source, "print(42)");
  assert.equal(snapshot.notebooks[0].cells[0].outputs[0].items[0].data, "42");
  await collector.dispose();
});

test("initial notebook failure is detected in the status and initial snapshot; failure beyond 64 cells is preserved", async () => {
  const state = setup();
  const cells = Array.from({ length: 80 }, (_, index) => ({
    index,
    kind: 2,
    document: {
      uri: state.uri("/lab/cell.py"),
      languageId: "python",
      getText: () => `cell_${index}`,
    },
    executionSummary: { success: index !== 79 },
    outputs:
      index === 79
        ? [
            {
              items: [
                {
                  mime: "application/vnd.code.notebook.error",
                  data: Buffer.from("ValueError"),
                },
              ],
            },
          ]
        : [],
  }));
  const notebook = {
    uri: state.uri("/lab/large.ipynb"),
    cellCount: cells.length,
    version: 1,
    getCells: () => cells,
  };
  state.vscode.workspace.notebookDocuments = [notebook];
  state.vscode.window.activeNotebookEditor = { notebook };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.equal(snapshot.hasError, true);
  assert.equal(collector.pendingSummary().runtimeError, true);
  assert.equal(snapshot.notebooks[0].cells.length, 64);
  assert.equal(
    snapshot.notebooks[0].cells.find((cell) => cell.index === 79)
      .executionSummary.success,
    false,
  );
  assert.equal(snapshot.collectionStatus, "partial");
  state.events.notebookChange({
    notebook,
    cellChanges: [
      { cell: cells[79], executionSummary: { success: true }, outputs: [] },
    ],
  });
  assert.equal(collector.pendingSummary().runtimeError, false);
  await collector.dispose();
});

test("notebook failure source and output are frozen before filesystem verification", async () => {
  const state = setup();
  let source = "raise ValueError()";
  const cell = {
    index: 0,
    kind: 2,
    document: { languageId: "python", getText: () => source },
    executionSummary: { success: false },
    outputs: [
      {
        items: [
          {
            mime: "application/vnd.code.notebook.error",
            data: Buffer.from("ValueError"),
          },
        ],
      },
    ],
  };
  const notebook = {
    uri: state.uri("/lab/lab.ipynb"),
    cellCount: 1,
    version: 1,
    getCells: () => [cell],
  };
  state.vscode.workspace.notebookDocuments = [notebook];
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  state.events.notebookChange({
    notebook,
    cellChanges: [{ cell, outputs: cell.outputs }],
  });
  source = 'print("fixed")';
  cell.outputs = [];
  cell.executionSummary = { success: true };
  notebook.version++;
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.equal(
    snapshot.notebooks[0].cells[0].document.source,
    "raise ValueError()",
  );
  assert.equal(
    snapshot.notebooks[0].cells[0].outputs[0].items[0].data,
    "ValueError",
  );
  assert.ok(
    !snapshot.collectionIssues.some(
      (issue) => issue.reason === "changed_after_event",
    ),
  );
  await collector.dispose();
});

test("monitoring reports upload failures and terminal coverage independently from runtime errors", async () => {
  const state = setup();
  state.vscode.window.terminals = [
    { name: "shell", shellIntegration: undefined },
  ];
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  assert.equal(
    collector.pendingSummary().monitoring.terminalCoverage,
    "partial",
  );
  collector.setDeliveryFailed(true);
  assert.equal(collector.pendingSummary().monitoring.deliveryFailed, true);
  assert.equal(collector.pendingSummary().runtimeError, false);
  collector.setDeliveryFailed(false);
  const terminal = state.vscode.window.terminals[0];
  terminal.shellIntegration = { cwd: state.uri("/lab") };
  state.events.shellIntegrationChange({
    terminal,
    shellIntegration: terminal.shellIntegration,
  });
  await waitFor(
    () =>
      collector.pendingSummary().monitoring.terminalCoverage === "integrated",
  );
  assert.equal(
    collector.pendingSummary().monitoring.terminalCoverage,
    "integrated",
  );
  assert.equal(collector.pendingSummary().monitoring.deliveryFailed, false);
  await collector.dispose();
});

test("error bursts bound event-time captures and identify the newest required evidence", async () => {
  const state = setup();
  let allowScan;
  state.vscode.workspace.findFiles = async () => {
    if (!allowScan)
      await new Promise((resolve) => {
        allowScan = resolve;
      });
    return [state.doc.uri];
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => allowScan);
  for (let index = 0; index < 31; index++) {
    state.events.taskEnd({
      execution: {
        task: { scope: state.vscode.TaskScope.Workspace, name: "task" + index },
      },
      exitCode: 1,
    });
  }
  const summary = collector.pendingSummary();
  assert.equal(summary.runtimeError, true);
  assert.equal(summary.monitoring.droppedCaptures, 8);
  assert.ok(summary.errorEvidenceAt);
  allowScan();
  const snapshots = [];
  for (let index = 0; index < 24; index++) {
    await waitFor(() => collector.pending().length);
    const snapshot = collector.pending()[0];
    snapshots.push(snapshot);
    collector.acknowledge([snapshot.id]);
  }
  assert.equal(snapshots[0].trigger, "connected");
  assert.equal(snapshots.at(-1).capturedAt, summary.errorEvidenceAt);
  assert.equal(collector.pending().length, 0);
  await collector.dispose();
});

test("opening a notebook with an existing failure captures matching evidence", async () => {
  const state = setup();
  state.vscode.workspace.onDidOpenNotebookDocument = (callback) => {
    state.events.notebookOpen = callback;
    return { dispose() {} };
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  collector.acknowledge([collector.pending()[0].id]);
  const cell = {
    index: 0,
    kind: 2,
    document: { languageId: "python", getText: () => "raise ValueError()" },
    executionSummary: { success: false },
    outputs: [],
  };
  const notebook = {
    uri: state.uri("/lab/failure.ipynb"),
    cellCount: 1,
    version: 1,
    getCells: () => [cell],
  };
  state.vscode.workspace.notebookDocuments = [notebook];
  state.events.notebookOpen(notebook);
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.equal(snapshot.trigger, "notebook_opened");
  assert.equal(snapshot.hasError, true);
  assert.equal(collector.pendingSummary().runtimeError, true);
  assert.equal(collector.pendingSummary().errorEvidenceAt, snapshot.capturedAt);
  await collector.dispose();
});

test("connection, save and terminal failure preserve distinct Problems and Terminal states, including delayed traceback", async () => {
  const state = setup();
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  const cwd = {
    ...state.vscode.workspace.workspaceFolders[0].uri,
    fsPath: "c:\\myeong-su\\test",
  };
  const terminal = { name: "PowerShell", shellIntegration: { cwd } };
  state.vscode.window.terminals = [terminal];
  const diagnostic = (message) => [
    [
      state.doc.uri,
      [{ severity: 1, message, range: { start: { line: 0, character: 0 } } }],
    ],
  ];
  const take = async () => {
    await waitFor(() => collector.pending().length);
    const snapshot = collector.pending()[0];
    collector.acknowledge([snapshot.id]);
    return snapshot;
  };
  state.setDiagnostics(diagnostic("connection warning"));
  await collector.initialize();
  const connected = await take();
  assert.equal(connected.trigger, "connected");
  assert.equal(connected.diagnostics[0].message, "connection warning");
  assert.equal(connected.terminalExecutions.length, 0);
  assert.equal(connected.terminalCoverage, "integrated");

  let finishOutput;
  const execution = {
    cwd,
    commandLine: { value: "python tmp.py" },
    async *read() {
      yield '\x1b]633;C\x07  File "C:\\myeong-su\\test\\tmp.py", line 1\r\n';
      await new Promise((resolve) => {
        finishOutput = resolve;
      });
      yield '    print(" H)asdasdasdasdasdasdㄴㅇㄴㅇㄴㅇㄴㄴㅇㄴㅇㄴ\r\n          ^\r\n\x1b[31mSyntaxError: unterminated string literal (detected at line 1)\x1b[0m\r\n(test) ';
    },
  };
  state.events.start({ terminal, execution });
  await waitFor(() => finishOutput);
  state.setDiagnostics(diagnostic("save warning"));
  state.events.save(state.doc);
  state.setDiagnostics(diagnostic("error-time warning"));
  state.events.end({ terminal, execution, exitCode: 1 });

  const retry = {
    cwd,
    commandLine: { value: "echo retry" },
    async *read() {
      yield "retry marker";
    },
  };
  state.events.start({ terminal, execution: retry });
  state.setDiagnostics(diagnostic("later warning"));
  finishOutput();
  await new Promise((resolve) => setImmediate(resolve));
  state.events.end({ terminal, execution: retry, exitCode: 0 });
  state.events.close(terminal);
  const snapshots = [await take(), await take()];
  const saved = snapshots.find((snapshot) => snapshot.trigger === "file_saved");
  const failed = snapshots.find(
    (snapshot) => snapshot.trigger === "terminal_error",
  );
  assert.equal(saved.diagnostics[0].message, "save warning");
  assert.match(saved.terminalExecutions[0].output, /File "C:\\myeong-su/);
  assert.doesNotMatch(
    saved.terminalExecutions[0].output,
    /SyntaxError|retry marker/,
  );
  assert.equal(failed.diagnostics[0].message, "error-time warning");
  assert.equal(
    failed.terminalExecutions[0].output,
    '(test) PS C:\\myeong-su\\test> python tmp.py\n  File "C:\\myeong-su\\test\\tmp.py", line 1\n    print(" H)asdasdasdasdasdasdㄴㅇㄴㅇㄴㅇㄴㄴㅇㄴㅇㄴ\n          ^\nSyntaxError: unterminated string literal (detected at line 1)\n(test) PS C:\\myeong-su\\test> ',
  );
  assert.equal(failed.terminalExecutions[0].exitCode, 1);
  assert.ok(failed.capturedAt > saved.capturedAt);
  await collector.dispose();
});

test("stalled completed execution is bounded and marked partial rather than borrowing a later command", async () => {
  const state = setup();
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  const cwd = state.vscode.workspace.workspaceFolders[0].uri;
  const terminal = { name: "PowerShell", shellIntegration: { cwd } };
  state.vscode.window.terminals = [terminal];
  let release;
  const execution = {
    cwd,
    commandLine: { value: "python tmp.py" },
    async *read() {
      yield "partial traceback";
      await new Promise((resolve) => {
        release = resolve;
      });
    },
  };
  state.events.start({ terminal, execution });
  await waitFor(() => release);
  const startedAt = Date.now();
  state.events.end({ terminal, execution, exitCode: 1 });
  await waitFor(() => collector.pending().length, 2800);
  const snapshot = collector.pending()[0];
  assert.ok(
    Date.now() - startedAt < 2800,
    "urgent core collection must not wait 3 seconds for terminal output",
  );
  assert.equal(snapshot.collectionStatus, "partial");
  assert.match(snapshot.terminalExecutions[0].output, /partial traceback/);
  release();
  await collector.dispose();
});

test("unverified terminal cwd reports restricted coverage without collecting unrelated output", async () => {
  const state = setup();
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  const terminal = { name: "PowerShell", shellIntegration: {} };
  state.vscode.window.terminals = [terminal];
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  collector.acknowledge([collector.pending()[0].id]);
  let readStarted = false;
  const execution = {
    commandLine: { value: "python tmp.py" },
    async *read() {
      readStarted = true;
      yield "unverified";
    },
  };
  state.events.start({ terminal, execution });
  state.events.save(state.doc);
  await waitFor(() => collector.pending().length);
  const saved = collector.pending()[0];
  assert.equal(readStarted, false);
  assert.equal(saved.terminalCoverage, "partial");
  assert.equal(saved.terminalExecutions.length, 0);
  assert.equal(saved.collectionStatus, "partial");
  await collector.dispose();
});

test("help request captures unsaved event-time source without marking a normal call as an error", async () => {
  const state = setup();
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  collector.acknowledge([collector.pending()[0].id]);
  state.setText("print(42)");
  const captureId = collector.captureHelpRequest();
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.equal(snapshot.id, captureId);
  assert.equal(snapshot.trigger, "help_requested");
  assert.equal(snapshot.hasError, false);
  assert.equal(snapshot.sources[0].content, "print(42)");
  await collector.dispose();
});

test("help request survives a saturated error capture queue", async () => {
  const state = setup();
  let releaseScan;
  state.vscode.workspace.findFiles = async () => {
    if (!releaseScan)
      await new Promise((resolve) => {
        releaseScan = resolve;
      });
    return [state.doc.uri];
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => releaseScan);
  for (let index = 0; index < 26; index++) {
    state.events.taskEnd({
      execution: {
        task: { scope: state.vscode.TaskScope.Workspace, name: "task" + index },
      },
      exitCode: 1,
    });
  }
  const latestError = collector.pendingSummary().errorEvidenceAt;
  state.setText("print(42)");
  collector.captureHelpRequest();
  releaseScan();
  const snapshots = [];
  for (let index = 0; index < 25; index++) {
    await waitFor(() => collector.pending().length);
    const snapshot = collector.pending()[0];
    snapshots.push(snapshot);
    await collector.acknowledge([snapshot.id]);
  }
  assert.ok(snapshots.some((snapshot) => snapshot.capturedAt === latestError));
  assert.equal(
    snapshots.find((snapshot) => snapshot.trigger === "help_requested")
      .sources[0].content,
    "print(42)",
  );
  await collector.dispose();
});

test("workspace folder change refreshes the initial view without another save", async () => {
  const state = setup();
  const workspaceListeners = [];
  state.vscode.workspace.onDidChangeWorkspaceFolders = (callback) => {
    workspaceListeners.push(callback);
    return { dispose() {} };
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  await collector.acknowledge([collector.pending()[0].id]);
  state.setText("print(99)");
  for (const callback of workspaceListeners)
    callback({ added: [], removed: [] });
  await waitFor(() => collector.pending().length);
  assert.equal(collector.pending()[0].sources[0].content, "print(99)");
  await collector.dispose();
});

test("source file limit reports partial evidence", async () => {
  const state = setup();
  for (let index = 0; index < 9; index++) {
    state.vscode.workspace.textDocuments.push({
      ...state.doc,
      uri: state.uri(`/lab/extra${index}.py`),
    });
  }
  state.vscode.window.tabGroups.all = [
    {
      tabs: state.vscode.workspace.textDocuments.map((document) => ({
        input: { uri: document.uri },
      })),
    },
  ];
  state.setDiagnostics(
    state.vscode.workspace.textDocuments.map((document) => [
      document.uri,
      [
        {
          severity: 0,
          message: "existing error",
          range: { start: { line: 0, character: 0 } },
        },
      ],
    ]),
  );
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  assert.equal(collector.pending()[0].collectionStatus, "partial");
  assert.equal(collector.pending()[0].sources.length, 8);
  await collector.dispose();
});

test("save overload retains the latest save and reports dropped captures", async () => {
  const state = setup();
  let releaseScan;
  state.vscode.workspace.findFiles = async () => {
    if (!releaseScan)
      await new Promise((resolve) => {
        releaseScan = resolve;
      });
    return [state.doc.uri];
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  await waitFor(() => releaseScan);
  for (let index = 0; index < 18; index++) {
    state.setText(`print(${index})`);
    state.events.save(state.doc);
  }
  assert.equal(collector.pendingSummary().monitoring.droppedCaptures, 5);
  releaseScan();
  const snapshots = [];
  for (let index = 0; index < 14; index++) {
    await waitFor(() => collector.pending().length);
    const snapshot = collector.pending()[0];
    snapshots.push(snapshot);
    collector.acknowledge([snapshot.id]);
  }
  assert.equal(snapshots.at(-1).sources[0].content, "print(17)");
  await collector.dispose();
});

test("clearing notebook output does not resolve a failure before successful execution", async () => {
  const state = setup();
  const cell = {
    index: 0,
    kind: 2,
    document: { languageId: "python", getText: () => "raise ValueError()" },
    executionSummary: { success: false, executionOrder: 1 },
    outputs: [],
  };
  const notebook = {
    uri: state.uri("/lab/retry.ipynb"),
    cellCount: 1,
    version: 1,
    getCells: () => [cell],
  };
  state.vscode.workspace.notebookDocuments = [notebook];
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  state.events.notebookChange({
    notebook,
    cellChanges: [{ cell, outputs: [] }],
  });
  assert.equal(collector.pendingSummary().runtimeError, true);
  state.events.notebookChange({
    notebook,
    cellChanges: [{ cell, executionSummary: { executionOrder: 2 } }],
  });
  assert.equal(collector.pendingSummary().runtimeError, true);
  state.events.notebookChange({
    notebook,
    cellChanges: [
      { cell, executionSummary: { success: true, executionOrder: 2 } },
    ],
  });
  assert.equal(collector.pendingSummary().runtimeError, false);
  await collector.dispose();
});

test("closing failed terminal retains error until matching command succeeds", async () => {
  const state = setup();
  const evidence = state.load("officialEvidence.js").createOfficialEvidence();
  const cwd = state.vscode.workspace.workspaceFolders[0].uri;
  const execute = (terminal, exitCode) => {
    const execution = {
      cwd,
      commandLine: { value: "python main.py" },
      async *read() {
        yield "output";
      },
    };
    state.events.start({ terminal, execution });
    state.events.end({ terminal, execution, exitCode });
  };
  const first = { name: "PowerShell", shellIntegration: { cwd } };
  execute(first, 1);
  state.events.close(first);
  assert.equal(evidence.hasRuntimeError(), true);
  execute({ name: "PowerShell", shellIntegration: { cwd } }, 0);
  assert.equal(evidence.hasRuntimeError(), false);
  evidence.dispose();
});

test("running command freezes observed output without treating ongoing execution as loss", async () => {
  const state = setup();
  const evidence = state.load("officialEvidence.js").createOfficialEvidence();
  const cwd = state.vscode.workspace.workspaceFolders[0].uri;
  const terminal = { name: "PowerShell", shellIntegration: { cwd } };
  state.vscode.window.terminals = [terminal];
  let release;
  const execution = {
    cwd,
    commandLine: { value: "python main.py" },
    async *read() {
      yield "before";
      await new Promise((resolve) => {
        release = resolve;
      });
      yield "after";
    },
  };
  state.events.start({ terminal, execution });
  await waitFor(() => release);
  const capture = evidence.captureDashboardTerminals();
  release();
  const result = await capture.complete();
  assert.equal(result.partial, false);
  assert.match(result.records[0].output, /before/);
  assert.doesNotMatch(result.records[0].output, /after/);
  evidence.dispose();
});

test("deleting a closed failed notebook clears its retained error", async () => {
  const state = setup();
  for (const [api, name] of [
    ["onDidCloseNotebookDocument", "notebookClose"],
    ["onDidDeleteFiles", "deleteFiles"],
  ]) {
    state.vscode.workspace[api] = (callback) => {
      state.events[name] = callback;
      return { dispose() {} };
    };
  }
  const cell = {
    index: 0,
    kind: 2,
    document: { languageId: "python", getText: () => "raise Error()" },
    executionSummary: { success: false },
    outputs: [],
  };
  const notebook = {
    uri: state.uri("/lab/failure.ipynb"),
    cellCount: 1,
    getCells: () => [cell],
  };
  state.vscode.workspace.notebookDocuments = [notebook];
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  await collector.initialize();
  state.vscode.workspace.notebookDocuments = [];
  state.events.notebookClose(notebook);
  assert.equal(collector.pendingSummary().runtimeError, true);
  state.events.deleteFiles({ files: [notebook.uri] });
  assert.equal(collector.pendingSummary().runtimeError, false);
  await collector.dispose();
});

test("urgent error can persist while a normal snapshot disk write is stalled", async () => {
  const state = setup();
  let releaseSave;
  const snapshots = [];
  const deliveryQueue = {
    enqueue: async (snapshot) => {
      if (snapshot.trigger === "file_saved")
        await new Promise((resolve) => {
          releaseSave = resolve;
        });
      snapshots.push(snapshot);
    },
    size: () => snapshots.length,
  };
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ deliveryQueue });
  state.events.save(state.doc);
  await waitFor(() => releaseSave);
  state.setDiagnostics([
    [
      state.doc.uri,
      [
        {
          severity: 0,
          message: "urgent",
          range: { start: { line: 0, character: 0 } },
        },
      ],
    ],
  ]);
  state.events.diagnostics();
  try {
    await waitFor(() =>
      snapshots.some((snapshot) => snapshot.trigger === "diagnostic_error"),
    );
    assert.equal(snapshots[0].projectTruncated, false);
    assert.ok(snapshots[0].projectFiles.includes("main.py"));
  } finally {
    releaseSave();
    await collector.dispose();
  }
});

test("successful local retry clears disk failure without clearing network failure", async () => {
  const state = setup();
  let attempts = 0;
  const snapshots = [];
  const deliveryQueue = {
    enqueue: async (snapshot) => {
      if (++attempts === 1) throw Error("temporary disk failure");
      snapshots.push(snapshot);
    },
    size: () => snapshots.length,
  };
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ deliveryQueue });
  await collector.initialize();
  await waitFor(() => attempts === 1);
  assert.equal(collector.pendingSummary().monitoring.deliveryFailed, true);
  collector.setDeliveryFailed(true);
  await waitFor(() => snapshots.length === 1);
  assert.equal(collector.pendingSummary().monitoring.deliveryFailed, true);
  collector.setDeliveryFailed(false);
  assert.equal(collector.pendingSummary().monitoring.deliveryFailed, false);
  await collector.dispose();
});

test("removing one diagnostic error captures recovery while another remains", async () => {
  const state = setup();
  const error = (message, line) => ({
    severity: 0,
    message,
    range: { start: { line, character: 0 } },
  });
  state.setDiagnostics([
    [state.doc.uri, [error("first", 0), error("second", 1)]],
  ]);
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    await collector.acknowledge([collector.pending()[0].id]);
    state.setDiagnostics([[state.doc.uri, [error("second", 1)]]]);
    state.events.diagnostics();
    await waitFor(() =>
      collector
        .pending()
        .some((snapshot) => snapshot.trigger === "error_resolved"),
    );
    const recovery = collector
      .pending()
      .find((snapshot) => snapshot.trigger === "error_resolved");
    assert.equal(recovery.hasError, true);
    assert.equal(recovery.diagnostics.length, 1);
    assert.equal(recovery.diagnostics[0].message, "second");
  } finally {
    await collector.dispose();
  }
});

test("recovering the most recent diagnostic switches analysis to the still unresolved occurrence", async () => {
  const state = setup();
  const error = (message, line) => ({
    severity: 0,
    message,
    range: { start: { line, character: 0 } },
  });
  const first = error("first unresolved error", 0),
    second = error("second temporary error", 1);
  state.setDiagnostics([[state.doc.uri, [first]]]);
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ aiAnalysisAllowed: true });
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    const initial = collector.pending()[0];
    assert.ok(initial.analysisTarget.id);
    await collector.acknowledge([initial.id]);
    state.setDiagnostics([[state.doc.uri, [first, second]]]);
    state.events.diagnostics();
    await waitFor(() => collector.pending().length);
    const newer = collector.pending()[0];
    assert.notEqual(newer.analysisTarget.id, initial.analysisTarget.id);
    await collector.acknowledge([newer.id]);
    state.setDiagnostics([[state.doc.uri, [first]]]);
    state.events.diagnostics();
    await waitFor(() => collector.pending().length);
    const recovery = collector.pending()[0];
    assert.equal(recovery.trigger, "error_resolved");
    assert.equal(recovery.analysisTarget.id, initial.analysisTarget.id);
    assert.equal(
      collector.pendingSummary().analysisTargetId,
      initial.analysisTarget.id,
    );
    assert.equal(
      collector.pendingSummary().errorEvidenceAt,
      initial.capturedAt,
    );
  } finally {
    await collector.dispose();
  }
});

test("file and folder structure events automatically collect without a save", async () => {
  const state = setup();
  const listeners = {};
  for (const name of [
    "onDidCreateFiles",
    "onDidDeleteFiles",
    "onDidRenameFiles",
  ]) {
    state.vscode.workspace[name] = (callback) => {
      (listeners[name] ??= []).push(callback);
      return { dispose() {} };
    };
  }
  const emit = (name, files) => {
    for (const callback of listeners[name]) callback({ files });
  };
  let paths = [state.doc.uri];
  let directories = [];
  state.vscode.workspace.findFiles = async () => paths;
  state.vscode.workspace.fs.readDirectory = async (uri) =>
    uri.path === "/lab" ? directories.map((name) => [name, 2]) : [];
  const originalStat = state.vscode.workspace.fs.stat;
  state.vscode.workspace.fs.stat = async (uri) =>
    directories.includes(uri.path.split("/").at(-1))
      ? { type: 2, size: 0, mtime: 0, ctime: 0 }
      : originalStat(uri);
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  const next = async () => {
    await waitFor(() => collector.pending().length);
    const snapshot = collector.pending()[0];
    await collector.acknowledge([snapshot.id]);
    return snapshot;
  };
  try {
    await collector.initialize();
    await next();
    const added = state.uri("/lab/new.py");
    const emptyFolder = state.uri("/lab/empty");
    paths = [state.doc.uri, added];
    directories = ["empty"];
    emit("onDidCreateFiles", [added, emptyFolder]);
    const created = await next();
    assert.equal(created.trigger, "file_structure_changed");
    assert.equal(created.hasError, false);
    assert.ok(created.projectFiles.includes("new.py"));
    assert.ok(created.projectFolders.includes("empty"));
    const renamed = state.uri("/lab/renamed.py");
    const renamedFolder = state.uri("/lab/renamed-folder");
    paths = [state.doc.uri, renamed];
    directories = ["renamed-folder"];
    emit("onDidRenameFiles", [
      { oldUri: added, newUri: renamed },
      { oldUri: emptyFolder, newUri: renamedFolder },
    ]);
    const changed = await next();
    assert.equal(changed.trigger, "file_structure_changed");
    assert.ok(changed.removedPaths.includes("new.py"));
    assert.ok(changed.projectFiles.includes("renamed.py"));
    assert.ok(!changed.projectFiles.includes("new.py"));
    assert.ok(changed.removedPaths.includes("empty"));
    assert.ok(changed.projectFolders.includes("renamed-folder"));
    assert.ok(!changed.projectFolders.includes("empty"));
    paths = [state.doc.uri];
    directories = [];
    emit("onDidDeleteFiles", [renamed, renamedFolder]);
    const deleted = await next();
    assert.ok(deleted.removedPaths.includes("renamed.py"));
    assert.ok(deleted.removedPaths.includes("renamed-folder"));
    assert.equal(deleted.projectFolders.length, 0);
    assert.ok(!deleted.projectFiles.includes("renamed.py"));
  } finally {
    await collector.dispose();
  }
});

test("filesystem watcher detects external structural changes and ignores excluded paths", async () => {
  const state = setup();
  let onCreate;
  state.vscode.workspace.createFileSystemWatcher = (pattern) => ({
    onDidCreate(callback) {
      if (pattern === "**/*") onCreate = callback;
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
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    await collector.acknowledge([collector.pending()[0].id]);
    onCreate(state.uri("/lab/node_modules/ignored.js"));
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.equal(collector.pending().length, 0);
    const added = state.uri("/lab/outside-editor.py");
    state.vscode.workspace.findFiles = async () => [state.doc.uri, added];
    onCreate(added);
    await waitFor(() => collector.pending().length);
    const snapshot = collector.pending()[0];
    assert.equal(snapshot.trigger, "file_structure_changed");
    assert.ok(snapshot.projectFiles.includes("outside-editor.py"));
  } finally {
    await collector.dispose();
  }
});

test("resolving a nonselected terminal error captures the remaining errors", async () => {
  const state = setup();
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  const cwd = state.vscode.workspace.workspaceFolders[0].uri;
  const terminal = { name: "PowerShell", shellIntegration: { cwd } };
  state.vscode.window.terminals = [terminal];
  async function execute(command, exitCode) {
    const execution = {
      cwd,
      commandLine: { value: command },
      async *read() {
        yield "output";
      },
    };
    state.events.start({ terminal, execution });
    state.events.end({ terminal, execution, exitCode });
  }
  async function next() {
    await waitFor(() => collector.pending().length);
    const snapshot = collector.pending()[0];
    await collector.acknowledge([snapshot.id]);
    return snapshot;
  }
  try {
    await collector.initialize();
    await next();
    await execute("python first.py", 1);
    assert.equal((await next()).trigger, "terminal_error");
    await execute("python second.py", 1);
    assert.equal((await next()).trigger, "terminal_error");
    await execute("python first.py", 0);
    const recovered = await next();
    assert.equal(recovered.trigger, "error_resolved");
    assert.equal(recovered.hasError, true);
  } finally {
    await collector.dispose();
  }
});

test("project scan waits for a slow directory without truncating the listing", async () => {
  const state = setup();
  const ordinaryStat = state.vscode.workspace.fs.stat;
  state.vscode.workspace.fs.stat = async (uri) =>
    uri.path === "/lab/slow"
      ? { type: 2, mtime: 0, ctime: 0, size: 0 }
      : ordinaryStat(uri);
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  const timers = [];
  try {
    state.vscode.workspace.fs.readDirectory = async (uri) =>
      uri.path === "/lab"
        ? [["slow", 2]]
        : new Promise((resolve) => {
            const timer = setTimeout(() => resolve([]), 250);
            timer.unref?.();
            timers.push(timer);
          });
    await collector.initialize();
    await waitFor(() => collector.pending().length, 3000);
    const snapshot = collector.pending()[0];
    assert.equal(snapshot.trigger, "connected");
    assert.equal(snapshot.projectTruncated, false);
    assert.ok(snapshot.projectFiles.includes("main.py"));
    assert.ok(snapshot.projectFolders.includes("slow"));
  } finally {
    for (const timer of timers) clearTimeout(timer);
    await collector.dispose();
  }
});

test("workspace roots carry opaque identity and publish an empty scope when the last folder is removed", async () => {
  const state = setup();
  const listeners = [];
  state.vscode.workspace.onDidChangeWorkspaceFolders = (callback) => {
    listeners.push(callback);
    return { dispose() {} };
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    const initial = collector.pending()[0];
    assert.match(initial.workspaceRoots[0].id, /^[a-f0-9]{64}$/);
    assert.equal(initial.workspaceRoots[0].prefix, "");
    assert.ok(!JSON.stringify(initial.workspaceRoots).includes("/lab"));
    await collector.acknowledge([initial.id]);
    state.vscode.workspace.workspaceFolders = [];
    state.vscode.workspace.getWorkspaceFolder = () => undefined;
    state.vscode.workspace.findFiles = async () => [];
    for (const callback of listeners) callback({ added: [], removed: [] });
    await waitFor(() => collector.pending().length);
    const changed = collector.pending()[0];
    assert.equal(changed.workspaceRoots.length, 0);
    assert.equal(changed.projectFiles.length, 0);
  } finally {
    await collector.dispose();
  }
});

test("unacknowledged removal notices survive later snapshots with the original deletion time", async () => {
  const state = setup();
  const listeners = [];
  state.vscode.workspace.onDidDeleteFiles = (callback) => {
    listeners.push(callback);
    return { dispose() {} };
  };
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    await collector.acknowledge([collector.pending()[0].id]);
    for (const callback of listeners)
      callback({ files: [state.uri("/lab/old.py")] });
    await waitFor(() => collector.pending().length);
    const removal = collector.pending()[0];
    assert.equal(removal.pathRemovals[0].path, "old.py");
    collector.captureHelpRequest();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await collector.reject([removal.id]);
    await waitFor(() => collector.pending().length);
    const repeated = collector.pending()[0];
    assert.equal(
      repeated.pathRemovals[0].removedAt,
      removal.pathRemovals[0].removedAt,
    );
    await collector.acknowledge([repeated.id]);
  } finally {
    await collector.dispose();
  }
});

test("diagnostic recovery includes inactive resolved files with or without remaining errors", async () => {
  const state = setup();
  const recoveredUri = state.uri("/lab/recovered.py");
  let recoveredText = "print(missing)";
  const recoveredDoc = {
    uri: recoveredUri,
    languageId: "python",
    version: 1,
    getText: () => recoveredText,
  };
  state.vscode.workspace.textDocuments.push(recoveredDoc);
  state.vscode.workspace.findFiles = async () => [state.doc.uri, recoveredUri];
  const diagnostic = (message) => ({
    severity: 0,
    message,
    range: { start: { line: 0, character: 0 } },
  });
  const otherError = diagnostic("remaining error");
  const resolvedError = diagnostic("resolved error");
  state.setDiagnostics([
    [state.doc.uri, [otherError]],
    [recoveredUri, [resolvedError]],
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
    await next();

    recoveredText = "print(1)";
    recoveredDoc.version++;
    state.setDiagnostics([[state.doc.uri, [otherError]]]);
    state.events.diagnostics();
    const partialRecovery = await next();
    assert.equal(partialRecovery.trigger, "error_resolved");
    assert.equal(partialRecovery.hasError, true);
    assert.equal(
      partialRecovery.sources.find(({ file }) => file === "recovered.py")
        ?.content,
      "print(1)",
    );
    assert.ok(
      partialRecovery.changedFiles.some(({ file }) => file === "recovered.py"),
    );

    state.setDiagnostics([[recoveredUri, [resolvedError]]]);
    state.events.diagnostics();
    const simultaneousChange = await next();
    assert.equal(simultaneousChange.trigger, "diagnostic_error");
    assert.ok(
      simultaneousChange.changedFiles.some(({ file }) => file === "main.py"),
    );

    recoveredText = "print(2)";
    recoveredDoc.version++;
    state.setDiagnostics([]);
    state.events.diagnostics();
    const fullRecovery = await next();
    assert.equal(fullRecovery.trigger, "error_resolved");
    assert.equal(fullRecovery.hasError, false);
    assert.equal(
      fullRecovery.sources.find(({ file }) => file === "recovered.py")?.content,
      "print(2)",
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(collector.pending().length, 0);
  } finally {
    await collector.dispose();
  }
});

test("inactive notebook recovery retains the recovered cell beyond the preview limit", async () => {
  const state = setup();
  const notebookUri = state.uri("/lab/recovered.ipynb");
  const cells = Array.from({ length: 80 }, (_, index) => ({
    index,
    kind: 2,
    document: {
      uri: state.uri(`/lab/cell-${index}.py`),
      languageId: "python",
      getText: () => `print(${index})`,
    },
    outputs: [],
    executionSummary: index === 79 ? { success: false } : null,
  }));
  const notebook = {
    uri: notebookUri,
    version: 1,
    cellCount: cells.length,
    getCells: () => cells,
  };
  state.vscode.workspace.notebookDocuments = [notebook];
  state.vscode.workspace.findFiles = async () => [state.doc.uri, notebookUri];
  state.setDiagnostics([
    [
      state.doc.uri,
      [
        {
          severity: 0,
          message: "remaining error",
          range: { start: { line: 0, character: 0 } },
        },
      ],
    ],
  ]);
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    await collector.acknowledge([collector.pending()[0].id]);

    const cell = cells[79];
    cell.executionSummary = { success: true };
    notebook.version++;
    state.events.notebookChange({
      notebook,
      cellChanges: [{ cell, executionSummary: cell.executionSummary }],
    });
    await waitFor(() => collector.pending().length);
    const snapshot = collector.pending()[0];
    assert.equal(snapshot.trigger, "error_resolved");
    assert.equal(snapshot.triggerFile, "recovered.ipynb");
    assert.equal(snapshot.hasError, true);
    const preview = snapshot.notebooks.find(
      ({ file }) => file === "recovered.ipynb",
    );
    assert.ok(preview.cells.length <= 64);
    assert.equal(
      preview.cells.find(({ index }) => index === 79)?.executionSummary.success,
      true,
    );
  } finally {
    await collector.dispose();
  }
});

test("Python and notebook cell diagnostics are collected together", () => {
  const state = setup();
  const notebookUri = state.uri("/lab/test.ipynb");
  const cellUri = {
    ...notebookUri,
    scheme: "vscode-notebook-cell",
    toString: () => "vscode-notebook-cell:/lab/test.ipynb#cell1",
  };
  state.vscode.workspace.notebookDocuments = [
    { uri: notebookUri, getCells: () => [{ document: { uri: cellUri } }] },
  ];
  const diagnostic = {
    severity: 0,
    message: "error",
    range: { start: { line: 0, character: 0 } },
  };
  state.setDiagnostics([
    [state.doc.uri, [diagnostic]],
    [cellUri, [diagnostic]],
  ]);
  const rows = state
    .load("evidence.js")
    .diagnosticsForWorkspace((uri) =>
      uri.scheme === "file" ? state.vscode.workspace.asRelativePath(uri) : null,
    );
  assert.equal(rows.length, 2);
  assert.equal(rows[1].file, "test.ipynb");
  assert.equal(rows[1].cellIndex, 0);
});

test("exhausted disk retries recover current monitoring state without a new editor event", async () => {
  const state = setup();
  let attempts = 0;
  const snapshots = [];
  const collector = state.load("workSnapshots.js").createWorkSnapshots({
    deliveryQueue: {
      enqueue: async (snapshot) => {
        if (++attempts <= 6) throw Error("disk unavailable");
        snapshots.push(snapshot);
      },
      size: () => snapshots.length,
      acknowledge: async () => {},
    },
  });
  try {
    await collector.initialize();
    const deadline = Date.now() + 20000;
    while (!snapshots.length && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].trigger, "connected");
    assert.equal(collector.pendingSummary().monitoring.deliveryFailed, true);
    await collector.acknowledge([snapshots[0].id]);
    assert.equal(collector.pendingSummary().monitoring.deliveryFailed, false);
    assert.equal(collector.pendingSummary().monitoring.deliveryLossCount, 1);
  } finally {
    await collector.dispose();
  }
});

test("rejected initial snapshot without file mutations schedules recovery", async () => {
  const state = setup();
  const collector = state.load("workSnapshots.js").createWorkSnapshots({
    deliveryRecoveryBaseMs: 50,
  });
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    const initial = collector.pending()[0];
    await collector.reject([initial.id]);
    await waitFor(() => collector.pending().length);
    assert.equal(collector.pending()[0].trigger, "connected");
    assert.notEqual(collector.pending()[0].id, initial.id);
  } finally {
    await collector.dispose();
  }
});

test("terminal output is published while a shell command is still running", async () => {
  const state = setup();
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ liveUpdates: true });
  let releaseOutput;
  const outputGate = new Promise((resolve) => {
    releaseOutput = resolve;
  });
  const terminal = {
    name: "shell",
    shellIntegration: { cwd: state.uri("/lab") },
  };
  const execution = {
    cwd: terminal.shellIntegration.cwd,
    commandLine: { value: "python main.py" },
    async *read() {
      yield "waiting for input\n";
      await outputGate;
      yield "input received\n";
    },
  };
  try {
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    collector.acknowledge([collector.pending()[0].id]);
    state.events.start({ terminal, execution });
    await waitFor(
      () =>
        collector
          .pending()
          .some(
            (snapshot) =>
              snapshot.trigger === "live_update" &&
              snapshot.terminalExecutions.some((record) =>
                record.output.includes("waiting for input"),
              ),
          ),
      5000,
    );
    collector.acknowledge([collector.pending()[0].id]);
    releaseOutput();
    await waitFor(
      () =>
        collector
          .pending()
          .some(
            (snapshot) =>
              snapshot.trigger === "live_update" &&
              snapshot.terminalExecutions.some((record) =>
                record.output.includes("input received"),
              ),
          ),
      5000,
    );
  } finally {
    releaseOutput();
    await collector.dispose();
  }
});
