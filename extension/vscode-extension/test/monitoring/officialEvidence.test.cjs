const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setup, waitFor } = require("../../test-support/vscodeHarness.cjs");
test("tool reads live unsaved source, rejects symlinks and sensitive/unknown paths", async () => {
  const state = setup(),
    collector = state.load("officialEvidence.js").createOfficialEvidence();
  state.setText("print(missing)");
  assert.equal(
    (await collector.invoke("read_source_file", { file: "main.py" })).content,
    "print(missing)",
  );
  assert.equal(state.reads(), 0);
  await assert.rejects(
    collector.invoke("read_source_file", { file: "link.py" }),
  );
  await assert.rejects(collector.invoke("read_source_file", { file: ".env" }));
  await assert.rejects(collector.invoke("executeCommand", {}));
  state.vscode.workspace.isTrusted = false;
  await assert.rejects(collector.invoke("get_diagnostics", {}));
  collector.dispose();
});
test("dashboard saves source and Agent reads current source independently", async () => {
  const state = setup(),
    collector = state
      .load("workSnapshots.js")
      .createWorkSnapshots({ aiAnalysisAllowed: true });
  state.events.save(state.doc);
  for (let attempt = 0; attempt < 50 && !collector.pending().length; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  const snapshot = collector.pending()[0];
  assert.equal(snapshot.sources[0].content, "print(1)");
  state.setText("print(2)");
  assert.equal(
    (await collector.invokeTool("read_source_file", { file: "main.py" }))
      .content,
    "print(2)",
  );
  assert.equal(snapshot.sources[0].content, "print(1)");
  collector.dispose();
});
test("shell integration reads at command start and retains latest execution only", async () => {
  const state = setup(),
    collector = state.load("officialEvidence.js").createOfficialEvidence();
  const terminal = {
    name: "shell",
    shellIntegration: { cwd: state.vscode.workspace.workspaceFolders[0].uri },
  };
  for (const output of ["old", "new"]) {
    const execution = {
      cwd: terminal.shellIntegration.cwd,
      commandLine: { value: "python main.py" },
      async *read() {
        yield output;
      },
    };
    state.events.start({ terminal, execution });
    await new Promise((resolve) => setImmediate(resolve));
    state.events.end({ terminal, execution, exitCode: 0 });
  }
  const records = (await collector.invoke("get_terminal_execution", {}))
    .records;
  assert.equal(records.length, 1);
  assert.equal(records[0].output, "new");
  assert.equal(records[0].exitCode, 0);
  const dashboard = (
    await collector.invoke("get_terminal_execution", {}, undefined, {
      dashboard: true,
    })
  ).records;
  assert.equal(dashboard.length, 1);
  assert.equal(dashboard[0].transcript, true);
  assert.match(dashboard[0].output, /old[\s\S]*new/);
  collector.dispose();
});

test("exact terminal lookup returns only the unresolved failed execution after other commands", async () => {
  const state = setup();
  const evidence = state.load("officialEvidence.js").createOfficialEvidence();
  const terminal = {
    name: "shell",
    shellIntegration: { cwd: state.uri("/lab") },
  };
  async function run(command, output, exitCode) {
    const execution = {
      cwd: terminal.shellIntegration.cwd,
      commandLine: { value: command },
      async *read() {
        yield output;
      },
    };
    state.events.start({ terminal, execution });
    await new Promise((resolve) => setImmediate(resolve));
    state.events.end({ terminal, execution, exitCode });
  }
  await run("python main.py", "ValueError: invalid input", 1);
  const failedId = evidence.activeRuntimeTargets()[0].executionId;
  await run("echo unrelated", "UNRELATED_OUTPUT", 0);
  const latest = await evidence.invoke("get_terminal_execution", {});
  assert.equal(latest.records[0].output, "UNRELATED_OUTPUT");
  const exact = await evidence.invoke("get_terminal_execution", {
    executionId: failedId,
  });
  assert.equal(exact.records.length, 1);
  assert.equal(exact.records[0].executionId, failedId);
  assert.equal(exact.records[0].output, "ValueError: invalid input");
  assert.equal(exact.records[0].exitCode, 1);
  assert.equal(exact.records[0].outputIncomplete, false);
  assert.equal(exact.nextOffset, null);
  assert.equal(
    (
      await evidence.invoke("get_terminal_execution", {
        executionId: "unknown-id",
      })
    ).records.length,
    0,
  );
  await run("python main.py", "success", 0);
  assert.equal(
    (await evidence.invoke("get_terminal_execution", { executionId: failedId }))
      .records.length,
    0,
  );
  evidence.dispose();
});

test("server and extension expose exactly the same 18 read-only tools", () => {
  const contract = require("../../src/capture/vscodeTools.cjs");
  const server = require("../../../../server/src/services/vscodeTools.cjs");
  // 문서의 제목 대신 실제 실행 계약을 검증한다.
  assert.equal(contract.tools.length, 18);
  assert.equal(
    new Set(contract.tools.map((tool) => tool.function.name)).size,
    18,
  );
  assert.deepEqual(contract.tools, server.tools);
  for (const old of [
    "diagnostics",
    "read_source",
    "terminal_output",
    "execution_state",
    "executeCommand",
  ])
    assert.equal(contract.validateCall(old, {}), false);
});

test("dashboard reads relevant sources and Agent independently reads closed sources", async () => {
  const state = setup();
  const other = state.vscode.Uri.joinPath(
    state.vscode.workspace.workspaceFolders[0].uri,
    "other.py",
  );
  const originalFind = state.vscode.workspace.findFiles;
  state.vscode.workspace.findFiles = async () => [
    ...(await originalFind()),
    other,
  ];
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ aiAnalysisAllowed: true });
  state.events.save(state.doc);
  for (let attempt = 0; attempt < 50 && !collector.pending().length; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  const snapshot = collector.pending()[0];
  assert.equal(snapshot.dashboardVersion, 1);
  assert.equal(snapshot.sources.length, 1);
  assert.ok(snapshot.projectFiles.includes("other.py"));
  assert.equal(
    snapshot.sources.find((source) => source.file === "other.py"),
    undefined,
  );
  assert.equal(state.reads(), 0);
  assert.equal(snapshot.projectSources, undefined);
  assert.equal(snapshot.analysis, undefined);
  assert.equal(collector.pendingSummary().environment, undefined);
  assert.equal(
    (await collector.invokeTool("read_source_file", { file: "other.py" }))
      .content,
    "disk",
  );
  assert.equal(state.reads(), 1);
  await collector.dispose();
});

test("directory tool rejects traversal and symlinks; tool returns names not file contents", async () => {
  const state = setup();
  state.vscode.workspace.fs.readDirectory = async () => [
    ["main.py", 1],
    [".env", 1],
    ["link.py", 65],
    ["src", 2],
  ];
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  const result = await collector.invoke("read_directory", { directory: "." });
  assert.deepEqual(
    Array.from(result.entries, (item) => item.name),
    ["main.py", "src"],
  );
  await assert.rejects(
    collector.invoke("read_directory", { directory: "../../" }),
  );
  await assert.rejects(
    collector.invoke("read_directory", { directory: "link.py" }),
  );
  assert.equal(state.reads(), 0);
  collector.dispose();
});

test("notebook source and execution are separate tools; images only in dashboard", async () => {
  const state = setup();
  const notebookUri = state.vscode.Uri.joinPath(
    state.vscode.workspace.workspaceFolders[0].uri,
    "lab.ipynb",
  );
  state.vscode.workspace.notebookDocuments = [
    {
      uri: notebookUri,
      notebookType: "jupyter-notebook",
      cellCount: 1,
      getCells: () => [
        {
          index: 0,
          kind: 2,
          document: { languageId: "python", getText: () => "print(42)" },
          executionSummary: { success: false, executionOrder: 1 },
          outputs: [
            {
              items: [
                {
                  mime: "application/x.notebook.stream.stdout",
                  data: Buffer.from("한글 출력"),
                },
                {
                  mime: "application/vnd.code.notebook.stderr",
                  data: Buffer.from("password=example-secret"),
                },
                { mime: "image/png", data: Buffer.from([137, 80, 78, 71]) },
              ],
            },
          ],
        },
      ],
    },
  ];
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  const source = await collector.invoke("get_notebook_cells", {
    file: "lab.ipynb",
  });
  assert.equal(source.cells[0].document.source, "print(42)");
  assert.equal(source.cells[0].outputs, undefined);
  const execution = await collector.invoke("get_notebook_execution", {
    file: "lab.ipynb",
  });
  assert.equal(execution.cells[0].document, undefined);
  assert.equal(execution.cells[0].outputs[0].items[0].data, "한글 출력");
  assert.equal(execution.cells[0].outputs[0].items[1].data, "[REDACTED]");
  assert.equal(execution.cells[0].outputs[0].items.length, 2);
  const dashboard = await collector.invoke(
    "get_notebook_execution",
    { file: "lab.ipynb" },
    undefined,
    { dashboard: true },
  );
  assert.equal(dashboard.cells[0].outputs[0].items[2].encoding, "base64");
  collector.dispose();
});

test("dashboard projects diagnostic and source fields; no consent blocks Agent and retains error triggers", async () => {
  const state = setup();
  let debugTrackerFactory;
  state.vscode.debug.registerDebugAdapterTrackerFactory = (_type, factory) => {
    debugTrackerFactory = factory;
    return { dispose() {} };
  };
  state.setDiagnostics([
    [
      state.doc.uri,
      [
        {
          severity: 0,
          message: "NameError",
          source: "python",
          code: "E1",
          range: {
            start: { line: 0, character: 3 },
            end: { line: 0, character: 7 },
          },
        },
        {
          severity: 3,
          message: "hint",
          range: { start: { line: 0, character: 0 } },
        },
      ],
    ],
  ]);
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ aiAnalysisAllowed: false });

  const tracker = debugTrackerFactory.createDebugAdapterTracker({
    workspaceFolder: state.vscode.workspace.workspaceFolders[0],
  });
  tracker.onDidSendMessage({
    type: "event",
    event: "output",
    get body() {
      assert.fail("Agent-only debug output read without consent");
    },
  });
  tracker.onDidSendMessage({
    type: "event",
    event: "stopped",
    body: {
      reason: "exception",
      get description() {
        assert.fail("Agent-only exception description read without consent");
      },
    },
  });
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.equal(snapshot.trigger, "debug_error");
  assert.equal(snapshot.diagnostics.length, 1);
  assert.equal(snapshot.diagnostics[0].column, 4);
  assert.deepEqual(Object.keys(snapshot.diagnostics[0]).sort(), [
    "cellIndex",
    "code",
    "column",
    "diagnosticId",
    "file",
    "line",
    "message",
    "severity",
    "source",
  ]);
  assert.equal(snapshot.sources[0].language, undefined);
  assert.equal(snapshot.sources[0].cursorLine, undefined);
  assert.deepEqual(Object.keys(collector.pendingSummary().diagnostics.counts), [
    "errors",
  ]);
  await assert.rejects(collector.invokeTool("get_diagnostics", {}), /consent/);
  const task = {
    scope: state.vscode.TaskScope.Workspace,
    name: "local-task-identity",
  };
  state.events.taskEnd({ execution: { task }, exitCode: 1 });
  collector.acknowledge([snapshot.id]);
  await waitFor(() => collector.pending().length);
  assert.equal(collector.pending()[0].trigger, "task_error");
  await collector.dispose();
});

test("AI consent permits bounded stopped-event detail and task failure identity without output history", async () => {
  const state = setup();
  let factory;
  state.vscode.debug.registerDebugAdapterTrackerFactory = (_type, value) => {
    factory = value;
    return { dispose() {} };
  };
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ aiAnalysisAllowed: true });
  const tracker = factory.createDebugAdapterTracker({
    workspaceFolder: state.vscode.workspace.workspaceFolders[0],
  });
  tracker.onDidSendMessage({
    type: "event",
    event: "output",
    get body() {
      assert.fail("debug output must not be collected");
    },
  });
  tracker.onDidSendMessage({
    type: "event",
    event: "stopped",
    body: {
      reason: "exception",
      description: "NameError: missing variable",
      text: "missing variable",
    },
  });
  await waitFor(() => collector.pendingSummary()?.runtimeError === true);
  const debug = await collector.invokeTool("get_debug_execution", {});
  assert.equal(debug.exceptionObserved, true);
  assert.equal(debug.failures[0].description, "NameError: missing variable");
  tracker.onDidSendMessage({ type: "event", event: "continued" });
  await waitFor(() => collector.pendingSummary()?.runtimeError === false);
  const task = {
    scope: state.vscode.TaskScope.Workspace,
    name: "local-task-identity",
  };
  state.events.taskEnd({ execution: { task }, exitCode: 1 });
  await waitFor(() => collector.pendingSummary()?.runtimeError === true);
  const taskResult = await collector.invokeTool("get_task_execution", {});
  assert.equal(taskResult.latestObservedFailure, true);
  assert.equal(taskResult.failures[0].name, "local-task-identity");
  assert.equal(taskResult.failures[0].exitCode, 1);
  state.events.taskEnd({ execution: { task }, exitCode: 0 });
  await waitFor(() => collector.pendingSummary()?.runtimeError === false);
  await collector.dispose();
});

test("terminal failure and next execution update current runtime error status without AI calls", async () => {
  const state = setup();
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ aiAnalysisAllowed: true });
  const terminal = {
    name: "shell",
    shellIntegration: { cwd: state.vscode.workspace.workspaceFolders[0].uri },
  };
  const execution = () => ({
    cwd: terminal.shellIntegration.cwd,
    commandLine: { value: "python main.py" },
    async *read() {
      yield "output";
    },
  });
  const failed = execution();
  state.events.start({ terminal, execution: failed });
  state.events.end({ terminal, execution: failed, exitCode: 1 });
  await waitFor(() => collector.pendingSummary()?.runtimeError === true);
  await waitFor(() => collector.pending().length > 0);
  assert.equal(collector.pending()[0].trigger, "terminal_error");
  assert.equal(collector.pending()[0].terminalErrorExecution.exitCode, 1);
  assert.equal(
    collector.pending()[0].terminalErrorExecution.cwd,
    terminal.shellIntegration.cwd.fsPath ?? terminal.shellIntegration.cwd.path,
  );
  assert.match(collector.pending()[0].terminalErrorExecution.output, /output/);
  const retry = execution();
  state.events.start({ terminal, execution: retry });
  state.events.end({ terminal, execution: retry, exitCode: 0 });
  await waitFor(() => collector.pendingSummary()?.runtimeError === false);
  await collector.dispose();
});

test("repeated identical failures preserve distinct terminal transcripts", async () => {
  const state = setup();
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  const terminal = {
    name: "shell",
    shellIntegration: { cwd: state.vscode.workspace.workspaceFolders[0].uri },
  };
  async function run(command, output, exitCode) {
    const execution = {
      cwd: terminal.shellIntegration.cwd,
      commandLine: { value: command },
      async *read() {
        yield output;
      },
    };
    state.events.start({ terminal, execution });
    await new Promise((resolve) => setImmediate(resolve));
    state.events.end({ terminal, execution, exitCode });
  }
  await run("python main.py", "SyntaxError", 1);
  await run("echo marker", "marker", 0);
  await run("python main.py", "SyntaxError", 1);
  await waitFor(() => collector.pending().length > 0);
  const first = collector.pending()[0];
  collector.acknowledge([first.id]);
  await waitFor(() => collector.pending().length > 0);
  const snapshots = [first, collector.pending()[0]].sort((a, b) =>
    a.capturedAt.localeCompare(b.capturedAt),
  );
  assert.notEqual(snapshots[0].id, snapshots[1].id);
  assert.doesNotMatch(snapshots[0].terminalExecutions[0].output, /marker/);
  assert.match(
    snapshots[1].terminalExecutions[0].output,
    /SyntaxError[\s\S]*marker[\s\S]*SyntaxError/,
  );
  await collector.dispose();
});

test("clear commands reset dashboard transcript while preserving the PowerShell prompt", async () => {
  const state = setup();
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  const terminal = {
    name: "PowerShell",
    shellIntegration: { cwd: state.vscode.workspace.workspaceFolders[0].uri },
  };
  async function run(command, output) {
    const execution = {
      cwd: terminal.shellIntegration.cwd,
      commandLine: { value: command },
      async *read() {
        yield output;
      },
    };
    state.events.start({ terminal, execution });
    await new Promise((resolve) => setImmediate(resolve));
    state.events.end({ terminal, execution, exitCode: 0 });
  }
  for (const command of ["clear", "cls", "Clear-Host"]) {
    await run("echo old", "old output\n(test)");
    await run(command, "");
    const result = await collector.invoke(
      "get_terminal_execution",
      {},
      undefined,
      { dashboard: true },
    );
    assert.match(result.records[0].output, /^\(test\) PS .+> $/);
    assert.doesNotMatch(
      result.records[0].output,
      /old output|clear|cls|Clear-Host/i,
    );
    await run("echo new", "new output");
    const next = await collector.invoke(
      "get_terminal_execution",
      {},
      undefined,
      { dashboard: true },
    );
    assert.match(next.records[0].output, /echo new[\s\S]*new output/);
    assert.doesNotMatch(next.records[0].output, /old output/);
  }
  collector.dispose();
});

test("debug sessions and task retries clear only their own error state", async () => {
  const state = setup();
  let factory;
  state.vscode.debug.registerDebugAdapterTrackerFactory = (_, value) => {
    factory = value;
    return { dispose() {} };
  };
  state.vscode.tasks.onDidStartTaskProcess = (callback) => {
    state.events.taskStart = callback;
    return { dispose() {} };
  };
  const evidence = state.load("officialEvidence.js").createOfficialEvidence();
  const workspaceFolder = state.vscode.workspace.workspaceFolders[0];
  const first = factory.createDebugAdapterTracker({
    id: "debug-first",
    workspaceFolder,
  });
  first.onDidSendMessage({
    type: "event",
    event: "stopped",
    body: { reason: "exception" },
  });
  const second = factory.createDebugAdapterTracker({
    id: "debug-second",
    workspaceFolder,
  });
  second.onDidSendMessage({ type: "event", event: "continued" });
  assert.equal(evidence.hasRuntimeError(), true);
  first.onDidSendMessage({ type: "event", event: "terminated" });
  assert.equal(evidence.hasRuntimeError(), false);

  const task = (name) => ({
    scope: state.vscode.TaskScope.Workspace,
    name,
    source: "test",
    definition: { type: "shell" },
  });
  state.events.taskEnd({ execution: { task: task("build") }, exitCode: 1 });
  state.events.taskStart({ execution: { task: task("lint") } });
  state.events.taskEnd({ execution: { task: task("lint") }, exitCode: 0 });
  assert.equal(evidence.hasRuntimeError(), true);
  state.events.taskStart({ execution: { task: task("build") } });
  assert.equal(evidence.hasRuntimeError(), true);
  state.events.taskEnd({ execution: { task: task("build") }, exitCode: 0 });
  assert.equal(evidence.hasRuntimeError(), false);
  evidence.dispose();
});

test("unrelated successful commands preserve independent terminal failure occurrences", async () => {
  const state = setup();
  const evidence = state.load("officialEvidence.js").createOfficialEvidence();
  const terminal = {
    name: "shell",
    shellIntegration: { cwd: state.uri("/lab") },
  };
  async function run(command, exitCode, cwd = terminal.shellIntegration.cwd) {
    const execution = {
      cwd,
      commandLine: { value: command },
      async *read() {
        yield "output";
      },
    };
    state.events.start({ terminal, execution });
    await new Promise((resolve) => setImmediate(resolve));
    state.events.end({ terminal, execution, exitCode });
  }
  await run("python main.py", 1);
  const firstFailureId = evidence.activeRuntimeTargets()[0].id;
  await run("echo ok", 0);
  assert.equal(evidence.activeRuntimeTargets()[0].id, firstFailureId);
  await run("python other.py", 1);
  assert.equal(evidence.activeRuntimeTargets().length, 2);
  await run("python main.py", 0, state.uri("/lab/other"));
  assert.equal(evidence.activeRuntimeTargets().length, 2);
  await run("python main.py", 0);
  assert.equal(evidence.activeRuntimeTargets().length, 1);
  assert.notEqual(evidence.activeRuntimeTargets()[0].id, firstFailureId);
  state.events.close(terminal);
  await run("echo ok", 0);
  assert.equal(evidence.hasRuntimeError(), true);
  await run("python other.py", 0);
  assert.equal(evidence.hasRuntimeError(), false);
  evidence.dispose();
});

test("task failure correlates only a unique matching shell execution; no match or ambiguity stays unlinked", async () => {
  const state = setup();
  state.vscode.tasks.onDidStartTaskProcess = (callback) => {
    state.events.taskStart = callback;
    return { dispose() {} };
  };
  const failures = [];
  const evidence = state.load("officialEvidence.js").createOfficialEvidence({
    collectAnalysisDetails: true,
    onTaskError: (event) => failures.push(event),
  });
  const taskExecution = (name) => ({
    task: {
      name,
      scope: state.vscode.TaskScope.Workspace,
      execution: { commandLine: "python main.py", options: { cwd: "/lab" } },
    },
  });
  const terminal = {
    name: "shell",
    shellIntegration: { cwd: state.uri("/lab") },
  };
  async function run(command, exitCode) {
    const execution = {
      cwd: terminal.shellIntegration.cwd,
      commandLine: { value: command },
      async *read() {
        yield "NameError: missing";
      },
    };
    state.events.start({ terminal, execution });
    await new Promise((resolve) => setImmediate(resolve));
    state.events.end({ terminal, execution, exitCode });
  }
  const matchedTask = taskExecution("matched");
  state.events.taskStart({ execution: matchedTask });
  await run("python main.py", 1);
  state.events.taskEnd({ execution: matchedTask, exitCode: 1 });
  const [matched] = failures;
  assert.equal(
    matched.target.terminalAssociation,
    "matched_command_cwd_time_exit",
  );
  assert.equal(
    matched.target.relatedExecutionId,
    matched.terminalCapture.initialErrorExecution.executionId,
  );
  assert.match(
    (await matched.terminalCapture.complete()).errorExecution.output,
    /NameError: missing/,
  );
  const unrelatedTask = taskExecution("unrelated");
  state.events.taskStart({ execution: unrelatedTask });
  await run("python other.py", 1);
  state.events.taskEnd({ execution: unrelatedTask, exitCode: 1 });
  assert.equal(failures[1].target.relatedExecutionId, undefined);
  const ambiguousTask = taskExecution("ambiguous");
  state.events.taskStart({ execution: ambiguousTask });
  await run("python main.py", 1);
  await run("python main.py", 1);
  state.events.taskEnd({ execution: ambiguousTask, exitCode: 1 });
  assert.equal(failures[2].target.relatedExecutionId, undefined);
  const mismatchedExit = taskExecution("different-exit");
  state.events.taskStart({ execution: mismatchedExit });
  await run("python main.py", 2);
  state.events.taskEnd({ execution: mismatchedExit, exitCode: 1 });
  assert.equal(failures[3].target.relatedExecutionId, undefined);
  evidence.dispose();
});

test("task snapshot includes only its correlated failed execution when AI sharing is allowed", async () => {
  const state = setup();
  state.vscode.tasks.onDidStartTaskProcess = (callback) => {
    state.events.taskStart = callback;
    return { dispose() {} };
  };
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ aiAnalysisAllowed: true });
  const terminal = {
    name: "shell",
    shellIntegration: { cwd: state.uri("/lab") },
  };
  const taskExecution = {
    task: {
      name: "build",
      scope: state.vscode.TaskScope.Workspace,
      execution: { commandLine: "python main.py", options: { cwd: "/lab" } },
    },
  };
  state.events.taskStart({ execution: taskExecution });
  const execution = {
    cwd: terminal.shellIntegration.cwd,
    commandLine: { value: "python main.py" },
    async *read() {
      yield "NameError: missing";
    },
  };
  state.events.start({ terminal, execution });
  await new Promise((resolve) => setImmediate(resolve));
  state.events.end({ terminal, execution, exitCode: 1 });
  state.events.taskEnd({ execution: taskExecution, exitCode: 1 });
  const captured = [];
  for (let index = 0; index < 2; index++) {
    await waitFor(() => collector.pending().length > 0);
    const snapshot = collector.pending()[0];
    captured.push(snapshot);
    collector.acknowledge([snapshot.id]);
  }
  const snapshot = captured.find((item) => item.trigger === "task_error");
  assert.ok(snapshot);
  assert.equal(
    snapshot.analysisTarget.relatedExecutionId,
    snapshot.terminalErrorExecution.executionId,
  );
  assert.match(snapshot.terminalErrorExecution.output, /NameError: missing/);
  collector.dispose();
});

test("diagnostic and notebook tools disclose actual source and output truncation", async () => {
  const state = setup();
  const notebookUri = state.uri("/lab/lab.ipynb");
  const longDiagnostic = "NameError: " + "x".repeat(5000);
  state.setDiagnostics([
    [
      state.doc.uri,
      [
        {
          severity: 0,
          message: longDiagnostic,
          range: { start: { line: 0, character: 0 } },
        },
      ],
    ],
  ]);
  state.vscode.workspace.notebookDocuments = [
    {
      uri: notebookUri,
      notebookType: "jupyter-notebook",
      cellCount: 1,
      getCells: () => [
        {
          index: 0,
          kind: 2,
          document: { languageId: "python", getText: () => "x".repeat(9000) },
          executionSummary: { success: false },
          outputs: [
            {
              items: [
                {
                  mime: "application/vnd.code.notebook.error",
                  data: Buffer.from("ValueError: " + "x".repeat(9000)),
                },
                {
                  mime: "application/vnd.code.notebook.stdout",
                  data: Buffer.from("Later output"),
                },
              ],
            },
          ],
        },
      ],
    },
  ];
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  const liveDiagnostics = await collector.invoke("get_diagnostics", {});
  const dashboardDiagnostics = collector.dashboardDiagnostics();
  assert.equal(liveDiagnostics.items[0].message.length, 500);
  assert.equal(liveDiagnostics.items[0].messageTruncated, true);
  assert.equal(dashboardDiagnostics.items[0].message.length, 4000);
  assert.equal(dashboardDiagnostics.items[0].messageTruncated, true);
  const source = await collector.invoke("get_notebook_cells", {
    file: "lab.ipynb",
  });
  assert.equal(source.cells[0].sourceTruncated, true);
  assert.equal(source.cells[0].document.source.length, 8000);
  const execution = await collector.invoke("get_notebook_execution", {
    file: "lab.ipynb",
  });
  assert.equal(execution.cells[0].outputsLimited, true);
  assert.equal(execution.cells[0].outputs[0].items[0].truncated, true);
  assert.equal(execution.cells[0].outputs[0].items[0].data.length, 8000);
  collector.dispose();
});

test("configuration scope follows the requested workspace file, not the active editor", async () => {
  const state = setup();
  const secondFolder = { name: "second", index: 1, uri: state.uri("/second") };
  state.vscode.workspace.workspaceFolders.push(secondFolder);
  const firstFolder = state.vscode.workspace.workspaceFolders[0];
  state.vscode.workspace.getWorkspaceFolder = (target) =>
    [firstFolder, secondFolder].find(
      (folder) =>
        target?.path === folder.uri.path ||
        target?.path?.startsWith(folder.uri.path + "/"),
    );
  state.vscode.workspace.asRelativePath = (target) => {
    const folder = state.vscode.workspace.getWorkspaceFolder(target);
    return folder
      ? folder.name + target.path.slice(folder.uri.path.length)
      : target.path;
  };
  state.vscode.workspace.fs.stat = async (target) => ({
    type: ["/lab", "/second"].includes(target.path)
      ? 2
      : target.path.endsWith("link.py")
        ? 65
        : 1,
  });
  const visited = [];
  state.vscode.workspace.getConfiguration = (section, resource) => {
    visited.push({ section, path: resource?.path });
    return {
      get: (key) =>
        key === "tabSize"
          ? resource?.path === "/second/main.py"
            ? 4
            : 2
          : undefined,
    };
  };
  const evidence = state.load("officialEvidence.js").createOfficialEvidence();
  const result = await evidence.invoke("get_workspace_configuration", {
    file: "second/main.py",
  });
  assert.equal(result.scope, "file");
  assert.equal(result.file, "second/main.py");
  assert.equal(result.editor.tabSize, 4);
  assert.equal(Object.hasOwn(result, "python"), false);
  assert.deepEqual(
    visited.map((item) => item.section),
    ["editor"],
  );
  assert.deepEqual(
    visited.map((item) => item.path),
    ["/second/main.py"],
  );
  const unscoped = await evidence.invoke("get_workspace_configuration", {});
  assert.equal(unscoped.scope, "unscoped");
  assert.equal(unscoped.file, null);
  assert.deepEqual(
    visited.slice(1).map((item) => item.path),
    [undefined],
  );
  for (const file of [
    "second/link.py",
    "../../main.py",
    "second/.env",
    "/second/main.py",
  ])
    await assert.rejects(
      evidence.invoke("get_workspace_configuration", { file }),
    );
  evidence.dispose();
});

test("long split terminal streams retain failure context for AI without changing dashboard transcript", async () => {
  const state = setup();
  let failure;
  const evidence = state.load("officialEvidence.js").createOfficialEvidence({
    collectAnalysisDetails: true,
    onTerminalError: (event) => {
      failure = event;
    },
  });
  const terminal = {
    name: "shell",
    shellIntegration: { cwd: state.uri("/lab") },
  };
  const message = "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'express'";
  const execution = {
    cwd: terminal.shellIntegration.cwd,
    commandLine: { value: "node main.mjs" },
    async *read() {
      yield "Starting execution\n" + "Normal progress\n".repeat(2000);
      yield "Loading dependency\nError [ERR_MODULE_";
      yield "NOT_FOUND]: Cannot find package 'express'\nDependency lookup failed\n";
      for (let index = 0; index < 8; index++)
        yield "Cleaning up\n".repeat(1000);
      yield "Final status";
    },
  };
  state.events.start({ terminal, execution });
  await new Promise((resolve) => setImmediate(resolve));
  state.events.end({ terminal, execution, exitCode: 1 });
  const selected = (await failure.terminalCapture.complete()).errorExecution;
  const live = (
    await evidence.invoke("get_terminal_execution", {
      executionId: failure.target.executionId,
    })
  ).records[0];
  for (const record of [selected, live]) {
    assert.equal(record.truncated, true);
    assert.ok(record.output.length <= 8000);
    assert.match(record.output, /terminal output omitted/);
    assert.ok(record.output.includes(message));
    assert.match(
      record.output,
      /Loading dependency\nError \[ERR_MODULE_NOT_FOUND\][^\n]+\nDependency lookup failed/,
    );
    assert.match(record.output, /Final status/);
  }
  const dashboard = (
    await evidence.invoke("get_terminal_execution", {}, undefined, {
      dashboard: true,
    })
  ).records[0];
  assert.ok(!dashboard.output.includes(message));
  assert.ok(!dashboard.output.includes("terminal output omitted"));
  evidence.dispose();
});

test("server and extension terminal evidence agree on error locations and bounded output", () => {
  const server = require("../../../../server/src/services/terminalEvidence.cjs");
  const extension = require("../../src/capture/terminalEvidence.cjs");
  const transcript = [
    "starting",
    "Error [ERR_MODULE_NOT_FOUND]: missing",
    ...Array.from({ length: 150 }, (_, index) => `normal output ${index}`),
    "Traceback (most recent call last):",
    "ValueError",
    "2 errors found",
  ].join("\n");
  const expectedErrors = [
    "Error [ERR_MODULE_NOT_FOUND]: missing",
    "ValueError",
  ];
  for (const implementation of [server, extension]) {
    assert.deepEqual(
      implementation.terminalErrorLines(transcript).map(({ text }) => text),
      expectedErrors,
    );
    const bounded = implementation.compactTerminalOutput(transcript, 750);
    assert.equal(bounded.truncated, true);
    assert.ok(bounded.output.length <= 750);
    assert.ok(bounded.output.includes(expectedErrors[0]));
    assert.ok(bounded.output.includes(implementation.OMITTED_OUTPUT));
  }
  assert.deepEqual(
    server.terminalErrorLines(transcript),
    extension.terminalErrorLines(transcript),
  );
  assert.deepEqual(
    server.compactTerminalOutput(transcript, 750),
    extension.compactTerminalOutput(transcript, 750),
  );
});

test("new and replacement integrated PowerShell terminals collect real shell event streams", async () => {
  const state = setup();
  const {
    createPowerShellIntegration,
    POLICY_VARIABLE,
  } = require("../../src/capture/powerShellIntegration");
  const environment = new Map();
  state.vscode.workspace.getConfiguration = () => ({ get: () => true });
  const integration = createPowerShellIntegration({
    vscode: state.vscode,
    platform: "win32",
    collection: {
      replace: (key, value) => environment.set(key, value),
      delete: (key) => environment.delete(key),
    },
  });
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  integration.sync(true);

  for (const output of [
    "first PowerShell output",
    "replacement PowerShell output",
  ]) {
    assert.equal(environment.has(POLICY_VARIABLE), false);
    const terminal = {
      name: "PowerShell",
      shellIntegration: { cwd: state.uri("/lab") },
    };
    state.vscode.window.terminals.push(terminal);
    integration.checkTerminal(terminal);
    const execution = {
      cwd: terminal.shellIntegration.cwd,
      commandLine: { value: "Write-Output 'test'" },
      async *read() {
        yield output;
      },
    };
    state.events.start({ terminal, execution });
    await new Promise(setImmediate);
    state.events.end({ terminal, execution, exitCode: 0 });
    const records = (
      await collector.invoke("get_terminal_execution", {}, undefined, {
        dashboard: true,
      })
    ).records;
    assert.ok(records.some((record) => record.output.includes(output)));
    state.vscode.window.terminals.splice(
      state.vscode.window.terminals.indexOf(terminal),
      1,
    );
    state.events.close(terminal);
    integration.cancelCheck(terminal);
  }
  integration.dispose();
  collector.dispose();
  assert.equal(environment.has(POLICY_VARIABLE), false);
});

test("preexisting integrated terminals are available; new and recovered terminals update status", async () => {
  const state = setup();
  const cwd = state.uri("/lab");
  const existingTerminal = { name: "PowerShell", shellIntegration: { cwd } };
  state.vscode.window.terminals.push(existingTerminal);
  let changes = 0;
  const collector = state.load("officialEvidence.js").createOfficialEvidence({
    onRuntimeStatusChange: () => changes++,
  });
  assert.equal(collector.terminalCoverage(), "integrated");

  const newTerminal = { name: "PowerShell" };
  state.vscode.window.terminals.push(newTerminal);
  state.events.terminalOpen(newTerminal);
  assert.equal(collector.terminalCoverage(), "unknown");
  newTerminal.shellIntegration = { cwd };
  state.events.shellIntegrationChange({ terminal: newTerminal });
  assert.equal(collector.terminalCoverage(), "integrated");

  const failed = {
    cwd,
    commandLine: { value: "echo test" },
    async *read() {
      throw Error("stream unavailable");
    },
  };
  state.events.start({ terminal: existingTerminal, execution: failed });
  await new Promise(setImmediate);
  assert.equal(collector.terminalCoverage(), "partial");

  const recovered = {
    cwd,
    commandLine: { value: "echo recovery" },
    async *read() {
      yield "recovered";
    },
  };
  state.events.start({ terminal: existingTerminal, execution: recovered });
  await new Promise(setImmediate);
  state.events.end({
    terminal: existingTerminal,
    execution: recovered,
    exitCode: 0,
  });
  assert.equal(collector.terminalCoverage(), "integrated");
  assert.ok(changes >= 4);

  state.vscode.window.terminals.splice(0, 2);
  state.events.close(existingTerminal);
  state.events.close(newTerminal);
  assert.equal(collector.terminalCoverage(), "none");
  collector.dispose();
});

test("existing and first PowerShell receive late native shell integration and collect subsequent commands", async () => {
  const state = setup();
  const {
    createPowerShellIntegration,
  } = require("../../src/capture/powerShellIntegration");
  const cwd = state.uri("/lab");
  const existing = { name: "PowerShell" };
  const first = { name: "PowerShell" };
  state.vscode.window.terminals.push(existing);
  state.vscode.workspace.getConfiguration = () => ({ get: () => true });
  const integration = createPowerShellIntegration({
    vscode: state.vscode,
    platform: "win32",
    collection: { replace() {}, delete() {} },
    findIntegrationScript: () => "C:\\VS Code\\shellIntegration.ps1",
  });
  const collector = state.load("officialEvidence.js").createOfficialEvidence();
  integration.sync(true);
  state.vscode.window.terminals.push(first);
  state.events.terminalOpen(first);
  integration.checkTerminal(first);
  assert.equal(collector.terminalCoverage(), "partial");
  for (const [terminal, output] of [
    [existing, "existing output"],
    [first, "first terminal output"],
  ]) {
    terminal.shellIntegration = { cwd };
    integration.shellIntegrationChanged(terminal);
    state.events.shellIntegrationChange({ terminal });
    const execution = {
      cwd,
      commandLine: { value: "Write-Output 'test'" },
      async *read() {
        yield output;
      },
    };
    state.events.start({ terminal, execution });
    await new Promise(setImmediate);
    state.events.end({ terminal, execution, exitCode: 0 });
    const records = (
      await collector.invoke("get_terminal_execution", {}, undefined, {
        dashboard: true,
      })
    ).records;
    assert.ok(records.some((record) => record.output.includes(output)));
  }
  assert.equal(collector.terminalCoverage(), "integrated");
  integration.dispose();
  collector.dispose();
});

test("first shell execution received before work collector initialization is present in initial snapshot", async () => {
  const state = setup();
  const collector = state.load("workSnapshots.js").createWorkSnapshots();
  const cwd = state.uri("/lab");
  const terminal = { name: "PowerShell", shellIntegration: { cwd } };
  state.vscode.window.terminals.push(terminal);
  state.events.terminalOpen(terminal);
  const execution = {
    cwd,
    commandLine: { value: "Write-Output 'first'" },
    async *read() {
      yield "first command output";
    },
  };
  state.events.start({ terminal, execution });
  await new Promise(setImmediate);
  state.events.end({ terminal, execution, exitCode: 0 });
  // 대기열 시작이 끝난 뒤 수집기를 초기화해도 최초 명령을 보존한다.
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  const snapshot = collector.pending()[0];
  assert.ok(
    snapshot.terminalExecutions.some((record) =>
      record.output.includes("first command output"),
    ),
  );
  await collector.dispose();
});

test("interpreter, launcher and environment errors survive output truncation in both packages", () => {
  const server = require("../../../../server/src/services/terminalEvidence.cjs");
  const extension = require("../../src/capture/terminalEvidence.cjs");
  const errors = [
    "Python was not found; run without arguments to install from the Microsoft Store, or disable this shortcut from Settings > Apps > Advanced app settings > App execution aliases.",
    "No installed Python found!",
    "No suitable Python runtime found",
    "No Python at 'C:\\Python311\\python.exe'",
    'Fatal error in launcher: Unable to create process using "python.exe script.py"',
    "/usr/bin/env: 'python': No such file or directory",
    "python: command not found",
    "The system cannot find the path specified.",
    "JAVA_HOME is set to an invalid directory: C:\\Java",
  ];
  for (const implementation of [server, extension]) {
    for (const message of errors) {
      const output = [
        ...Array.from({ length: 100 }, () => "normal output"),
        message,
        ...Array.from({ length: 100 }, () => "normal output"),
      ].join("\n");
      const lines = implementation.terminalErrorLines(output);
      assert.equal(lines.length, 1, message);
      assert.equal(
        output.slice(lines[0].offset, lines[0].offset + message.length),
        message,
      );
      assert.ok(
        implementation
          .compactTerminalOutput(output, 1000)
          .output.includes(message),
        message,
      );
    }
    assert.deepEqual(
      implementation.terminalErrorLines(
        "Python 3.13.14\nJAVA_HOME is set\n0 errors",
      ),
      [],
    );
  }
});

for (const { policy, initialIntegration, openedAfterConnection = false } of [
  { policy: "Restricted", initialIntegration: undefined },
  { policy: "Restricted", initialIntegration: {} },
  { policy: "Restricted", initialIntegration: undefined, openedAfterConnection: true },
]) {
  test(`automatic ${policy} PowerShell recreation (${openedAfterConnection ? "new" : "existing"} terminal) publishes subsequent command and output to dashboard snapshots`, async (t) => {
    const state = setup();
    const {
      createPowerShellIntegration,
      POLICY_VARIABLE,
    } = require("../../src/capture/powerShellIntegration");
    const cwd = { ...state.uri("/lab"), fsPath: "C:\\lab" };
    const terminals = state.vscode.window.terminals;
    const original = {
      name: "PowerShell",
      creationOptions: { cwd },
      shellIntegration: initialIntegration,
      state: { isInteractedWith: true },
      dispose() {
        terminals.splice(terminals.indexOf(this), 1);
        state.events.close(this);
        integration.cancelCheck(this);
      },
    };
    if (!openedAfterConnection) terminals.push(original);
    state.vscode.workspace.getConfiguration = () => ({ get: () => true });
    let replacement;
    state.vscode.window.createTerminal = (options) => {
      assert.equal(options.env[POLICY_VARIABLE], "RemoteSigned");
      replacement = { name: options.name, creationOptions: options };
      terminals.push(replacement);
      state.events.terminalOpen(replacement);
      integration.checkTerminal(replacement);
      return replacement;
    };
    const collector = state
      .load("workSnapshots.js")
      .createWorkSnapshots({ aiAnalysisAllowed: true, liveUpdates: true });
    const integration = createPowerShellIntegration({
      vscode: state.vscode,
      platform: "win32",
      collection: { replace() {}, delete() {} },
      existingCheckDelayMs: 5,
      isTerminalIdle: async () => false,
      inspectPolicy: async () => ({
        shellPath:
          "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        effectivePolicy: policy,
        groupPolicy: "Undefined",
      }),
    });
    t.after(async () => {
      integration.dispose();
      await collector.dispose();
    });
    await collector.initialize();
    await waitFor(() => collector.pending().length);
    assert.equal(collector.pending()[0].terminalCoverage, openedAfterConnection ? "none" : "partial");
    await collector.acknowledge([collector.pending()[0].id]);
    integration.sync(true);
    if (openedAfterConnection) {
      terminals.push(original);
      state.events.terminalOpen(original);
      integration.checkTerminal(original);
    }
    await waitFor(() => Boolean(replacement));
    // 셸 통합 객체만 먼저 생성된 단계에서는 원본을 보존한다.
    replacement.shellIntegration = {};
    integration.shellIntegrationChanged(replacement);
    assert.deepEqual(terminals, [original, replacement]);
    replacement.shellIntegration = { cwd };
    integration.shellIntegrationChanged(replacement);
    state.events.shellIntegrationChange({ terminal: replacement });
    await waitFor(() => terminals.length === 1);
    assert.deepEqual(terminals, [replacement]);

    const execution = {
      cwd,
      commandLine: { value: "Write-Output 'recreated terminal'" },
      async *read() {
        yield "recreated terminal output";
      },
    };
    state.events.start({ terminal: replacement, execution });
    await new Promise(setImmediate);
    state.events.end({ terminal: replacement, execution, exitCode: 0 });

    // 데이터 전송 큐에 쌓인 연결 스냅샷을 처리하며 실제 대시보드용 터미널 데이터가 생성되는지 확인한다.
    let collected;
    await waitFor(() => {
      for (const snapshot of collector.pending()) {
        const record = snapshot.terminalExecutions?.find((item) =>
          item.output.includes("recreated terminal output"),
        );
        if (record) {
          collected = record;
          return true;
        }
        collector.acknowledge([snapshot.id]);
      }
      return false;
    }, 5000);
    assert.match(collected.output, /Write-Output/);
    assert.match(collected.output, /recreated terminal output/);
    assert.equal(collected.exitCode, 0);
  });
}

test("protected or unknown terminal cwd does not suppress an eligible terminal stream", async (t) => {
  const state = setup();
  const logs = [];
  const collector = state.load("officialEvidence.js").createOfficialEvidence({
    isProtectedUri: (cwd) => cwd.path === "/lab/protected",
    logger: (level, event, error, details) => logs.push({ event, details }),
  });
  t.after(() => collector.dispose());
  const allowedCwd = state.uri("/lab");
  const restrictedCwd = state.uri("/lab/protected");
  const allowed = { name: "PowerShell", shellIntegration: { cwd: allowedCwd } };
  const restricted = {
    name: "PowerShell",
    shellIntegration: { cwd: restrictedCwd },
  };
  const unknown = { name: "PowerShell", shellIntegration: {} };
  state.vscode.window.terminals.push(allowed, restricted, unknown);
  function execution(cwd, output, mustRead) {
    return {
      cwd,
      commandLine: { value: "Write-Output 'test'" },
      async *read() {
        assert.ok(mustRead, "수집 범위 밖의 데이터는 읽지 않아야 함");
        yield output;
      },
    };
  }
  for (const [terminal, command] of [
    [restricted, execution(restrictedCwd, "protected", false)],
    [unknown, execution(undefined, "unknown", false)],
    [allowed, execution(allowedCwd, "LCT_TEST", true)],
  ]) {
    state.events.start({ terminal, execution: command });
    await new Promise(setImmediate);
    state.events.end({ terminal, execution: command, exitCode: 0 });
  }
  const records = (await collector.captureDashboardTerminals().complete())
    .records;
  assert.equal(records.length, 1);
  assert.match(records[0].output, /LCT_TEST/);
  assert.deepEqual(
    logs
      .filter(({ event }) => event === "terminal_execution_skipped")
      .map(({ details }) => details.reason),
    ["protected_path", "cwd_unavailable"],
  );
  assert.equal(collector.terminalCoverage(), "partial");
});

test("terminal output is queued even when other snapshot evidence collection throws", async (t) => {
  const state = setup();
  const collector = state
    .load("workSnapshots.js")
    .createWorkSnapshots({ liveUpdates: true });
  t.after(() => collector.dispose());
  await collector.initialize();
  await waitFor(() => collector.pending().length);
  await collector.acknowledge([collector.pending()[0].id]);

  // 탭 조회 실패가 터미널 전송을 막지 않아야 한다.
  Object.defineProperty(state.vscode.window.tabGroups, "all", {
    get() {
      throw Error("editor tabs unavailable");
    },
  });
  const cwd = state.uri("/lab");
  const terminal = { name: "PowerShell", shellIntegration: { cwd } };
  state.vscode.window.terminals.push(terminal);
  const execution = {
    cwd,
    commandLine: { value: 'Write-Output "LCT_TEST"' },
    async *read() {
      yield "LCT_TEST";
    },
  };
  state.events.start({ terminal, execution });
  await new Promise(setImmediate);
  state.events.end({ terminal, execution, exitCode: 0 });
  await waitFor(() => collector.pending().length, 5000);
  const snapshot = collector.pending()[0];
  assert.equal(snapshot.collectionStatus, "partial");
  assert.equal(snapshot.trigger, "live_update");
  assert.match(snapshot.terminalExecutions[0].output, /LCT_TEST/);
  assert.equal(snapshot.terminalExecutions[0].exitCode, 0);
});

test("terminal error candidates with zero or unknown exit codes retain exact execution output", async () => {
  for (const exitCode of [0, undefined]) {
    const state = setup();
    const evidence = state.load("officialEvidence.js").createOfficialEvidence();
    const terminal = {
      name: "shell",
      shellIntegration: { cwd: state.uri("/lab") },
    };
    const execution = {
      cwd: terminal.shellIntegration.cwd,
      commandLine: { value: "custom-tool" },
      async *read() {
        yield "ValueError: invalid input";
      },
    };
    state.events.start({ terminal, execution });
    state.events.end({ terminal, execution, exitCode });
    await waitFor(() => evidence.activeRuntimeTargets().length === 1);
    const { executionId } = evidence.activeRuntimeTargets()[0];
    const { records } = await evidence.invoke("get_terminal_execution", {
      executionId,
    });
    assert.equal(records.length, 1);
    assert.equal(records[0].exitCode, exitCode ?? null);
    assert.match(records[0].output, /ValueError: invalid input/);
    evidence.dispose();
  }
});

test("non-trackable terminals do not degrade terminalCoverage and observed integration marks integrated", async () => {
  const state = setup();
  const evidence = state.load("officialEvidence.js").createOfficialEvidence();
  const hiddenTerminal = {
    name: "hidden-task",
    creationOptions: { hideFromUser: true },
  };
  const featureTerminal = {
    name: "feature-shell",
    creationOptions: { isFeatureTerminal: true },
  };
  const exitedTerminal = {
    name: "closed-shell",
    exitStatus: { code: 0 },
  };
  const userTerminal = {
    name: "pwsh",
    shellIntegration: undefined,
  };
  state.vscode.window.terminals.push(hiddenTerminal, featureTerminal, exitedTerminal, userTerminal);
  assert.equal(evidence.terminalCoverage(), "partial");

  const execution = {
    cwd: state.uri("/lab"),
    commandLine: { value: "echo ok" },
    async *read() {
      yield "ok";
    },
  };
  state.events.start({ terminal: userTerminal, execution });
  assert.equal(evidence.terminalCoverage(), "integrated");
  state.events.end({ terminal: userTerminal, execution, exitCode: 0 });
  await new Promise(setImmediate);
  assert.equal(evidence.terminalCoverage(), "integrated");
  const dashboardCapture = await evidence.captureDashboardTerminals(userTerminal);
  assert.equal(dashboardCapture.coverage, "integrated");
  evidence.dispose();
});
