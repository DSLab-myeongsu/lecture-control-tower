const vscode = require("vscode");
const { randomUUID, createHash } = require("node:crypto");
const { isAbsolute, normalize } = require("node:path");
const {
  redactContent,
  diagnosticsForWorkspace,
  notebookLocationsForWorkspace,
  activeUri,
} = require("./evidence");
const { savedNotebookPreview } = require("./savedNotebookPreview");
const {
  validateCall,
  validateDashboardSourceCall,
} = require("./vscodeTools.cjs");
const {
  createTerminalOutputCapture,
  compactTerminalOutput,
  terminalErrorLines,
} = require("./terminalEvidence.cjs");
const excluded =
  /(?:^|\/)(?:node_modules|\.venv|venv|\.git|\.ssh|\.aws|\.vscode|\.idea|dist|build|__pycache__|\.ipynb_checkpoints|\.env(?:\.[^/]*)?|[^/]*(?:credential|secret|token|password|private[_-]?key)[^/]*)(?:\/|$)|\.(?:pem|key|pfx|p12|lock)$/i;
const source =
  /\.(?:py|pyi|js|jsx|ts|tsx|mjs|cjs|java|c|cpp|h|hpp|cs|go|rs|rb|php|swift|kt|scala|r|sql|html|css|vue|svelte|sh|ps1|json|toml|yaml|yml|xml|md|txt|cfg|ipynb)$/i;
const MAX_PROJECT_FILE_PATHS = 2001;
const excludeGlob =
  "**/{node_modules,.venv,venv,.git,.ssh,.aws,.vscode,.idea,dist,build,__pycache__,.ipynb_checkpoints}/**";
const clean = (value) => redactContent(value).slice(0, 24000);
const unreadableFileError = (message) =>
  Object.assign(Error(message), {
    permanent: true,
    code: "UNSUPPORTED_FILE",
  });
const commandText = (value) =>
  /password|passwd|secret|token|authorization|api[_ -]?key|credential|(?:^|\s)(?:-p|--password|--user|--header|-H)(?:\s|=|$)/i.test(
    String(value),
  )
    ? "[민감 명령 생략]"
    : clean(value);
function relativeFile(uri) {
  if (!uri || !vscode.workspace.getWorkspaceFolder(uri)) return null;
  const file = vscode.workspace.asRelativePath(uri, true).replace(/\\/g, "/");
  return file &&
    !excluded.test(file) &&
    !/(?:^|\/)server\/data(?:\/|$)/i.test(file)
    ? file
    : null;
}
function fileName(uri) {
  const file = relativeFile(uri);
  return file && source.test(file) ? file : null;
}
function openFiles() {
  return [
    ...new Set(
      (vscode.window.tabGroups?.all ?? [])
        .flatMap((group) =>
          group.tabs.flatMap((tab) =>
            [tab.input?.uri, tab.input?.original, tab.input?.modified].map(
              fileName,
            ),
          ),
        )
        .filter(Boolean),
    ),
  ];
}
// 알려진 워크스페이스 내부 경로만 허용하며 심볼릭 링크는 추적하지 않는다.
async function resolveDirectory(directory) {
  if (
    directory.includes("\\") ||
    directory.startsWith("/") ||
    /^[A-Za-z]:/.test(directory)
  )
    throw Error("Invalid directory");
  const folders = vscode.workspace.workspaceFolders ?? [];
  const parts = directory === "." ? [] : directory.split("/");
  if (parts.some((part) => !part || part === "." || part === ".."))
    throw Error("Invalid directory");
  const folder =
    folders.length === 1
      ? folders[0]
      : folders.find((item) => item.name === parts[0]);
  if (!folder || folder.uri.scheme !== "file")
    throw Error("Workspace directory unavailable");
  if (
    folders.length !== 1 ||
    (parts[0] === folder.name &&
      vscode.workspace.asRelativePath(folder.uri, true) === folder.name)
  )
    parts.shift();
  let uri = folder.uri;
  if ((await vscode.workspace.fs.stat(uri)).type !== vscode.FileType.Directory)
    throw Error("Invalid root");
  for (const part of parts) {
    uri = vscode.Uri.joinPath(uri, part);
    if (
      !relativeFile(uri) ||
      (await vscode.workspace.fs.stat(uri)).type !== vscode.FileType.Directory
    )
      throw Error("Invalid directory");
  }
  return uri;
}
async function verifiedFile(uri) {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (
    !folder ||
    !relativeFile(uri) ||
    uri.scheme !== "file" ||
    folder.uri.scheme !== "file"
  )
    return false;
  // 워크스페이스 루트를 포함한 모든 경로 구성 요소의 심볼릭 링크를 거부한다.
  const relative = uri.path
    .slice(folder.uri.path.replace(/\/$/, "").length)
    .replace(/^\//, "");
  let current = folder.uri;
  if (
    (await vscode.workspace.fs.stat(current)).type !== vscode.FileType.Directory
  )
    return false;
  const parts = relative.split("/");
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i] || parts[i] === ".." || parts[i] === ".") return false;
    current = vscode.Uri.joinPath(current, parts[i]);
    const stat = await vscode.workspace.fs.stat(current);
    if (
      stat.type !==
      (i === parts.length - 1
        ? vscode.FileType.File
        : vscode.FileType.Directory)
    )
      return false;
  }
  return true;
}
// 설정 조회도 소스 조회와 동일한 작업 영역 경로 검증을 적용한다.
async function resolveConfigurationFile(file) {
  if (
    !source.test(file) ||
    excluded.test(file) ||
    file.includes("\\") ||
    file.startsWith("/") ||
    /^[A-Za-z]:/.test(file) ||
    file.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw Error("Invalid configuration file");
  const candidates = [
    ...(vscode.workspace.textDocuments ?? []),
    ...(vscode.workspace.notebookDocuments ?? []),
  ]
    .filter((document) => fileName(document.uri) === file)
    .map((document) => document.uri);
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const paths = [file];
    if (file.startsWith(folder.name + "/"))
      paths.push(file.slice(folder.name.length + 1));
    for (const path of paths) {
      const uri = path
        .split("/")
        .reduce(
          (parent, part) => vscode.Uri.joinPath(parent, part),
          folder.uri,
        );
      if (fileName(uri) === file) candidates.push(uri);
    }
  }
  const verified = new Map();
  for (const uri of candidates) {
    try {
      if (await verifiedFile(uri)) verified.set(uri.toString(), uri);
    } catch {
      /* 유효하지 않은 후보 제외 */
    }
  }
  if (verified.size !== 1)
    throw Error("Configuration file unavailable or ambiguous");
  return verified.values().next().value;
}
async function listFiles(signal, dashboard = false) {
  signal?.throwIfAborted();
  // 파일 시스템 읽기와 달리 findFiles는 VS Code 취소 토큰을 지원한다.
  const cancellation =
    signal && vscode.CancellationTokenSource
      ? new vscode.CancellationTokenSource()
      : null;
  const cancel = () => cancellation?.cancel();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const uris = await vscode.workspace.findFiles(
      "**/*",
      excludeGlob,
      dashboard ? undefined : MAX_PROJECT_FILE_PATHS,
      cancellation?.token,
    );
    signal?.throwIfAborted();
    // 제외 경로를 제거하기 전에 검색 한도 도달 여부를 보존한다.
    return {
      files: uris.filter((uri) => relativeFile(uri)),
      searchLimited: !dashboard && uris.length >= MAX_PROJECT_FILE_PATHS,
    };
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancellation?.dispose();
  }
}
const diagnosticId = (item) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        item.file,
        item.cellIndex,
        item.line,
        item.column,
        item.source,
        item.code,
        item.message,
      ]),
    )
    .digest("hex");
function createOfficialEvidence({
  canCollect = () => vscode.workspace.isTrusted,
  isProtectedUri = () => false,
  collectAnalysisDetails = false,
  notebookFailureId = () => null,
  onTerminalError = () => {},
  onDebugError = () => {},
  onTaskError = () => {},
  onRuntimeStatusChange = () => {},
  onTerminalChanged = () => {},
  logger = () => {},
  onWorkspaceFileChanged = () => {},
  onWorkspaceStructureChanged = () => {},
} = {}) {
  const subscriptions = [],
    terminals = new Map(),
    executions = new WeakMap(),
    executionHistories = new WeakMap(),
    terminalHistory = new Map(),
    outputReads = new WeakMap(),
    unavailableTerminals = new Map(),
    pendingTerminalIntegrations = new Map(),
    observedTerminalCwds = new WeakMap(),
    observedTerminalIntegrations = new WeakSet(),
    terminalSkipReasons = new WeakMap(),
    observedTerminalExecutions = new WeakSet();
  const failedDebugSessions = new Map(),
    failedTasks = new Map();
  // 동일 작업 디렉터리의 동일 명령 성공만 해당 오류를 해결한다.

  const terminalTargets = new Map(),
    closedTerminalTargets = new Map(),
    unfingerprintedTerminalTargetKeys = new Set();
  const activeRuntimeTargets = () =>
    [...terminalTargets.values()]
      .flatMap((targets) => [...targets.values()])
      .concat(
        [...closedTerminalTargets.values()],
        [...failedDebugSessions.values()],
        [...failedTasks.values()],
      );
  const executionFingerprints = new WeakMap(),
    executionWorkingDirectories = new WeakMap();
  const commandFingerprint = (cwd, command) =>
    typeof cwd === "string" &&
    isAbsolute(cwd) &&
    typeof command === "string" &&
    command.trim()
      ? createHash("sha256")
          .update(JSON.stringify([normalize(cwd), command.trim()]))
          .digest("hex")
      : null;
  // 명시적 셸 명령과 작업 경로·종료 코드·시점이 유일하게 일치할 때만 연결한다.

  const runningTaskObservations = new Map();
  const TASK_EVENT_TOLERANCE_MS = 2000;
  const MAX_TASK_CANDIDATES = 8;
  const observeTerminalForTasks = (terminal, record) => {
    const fingerprint = executionFingerprints.get(record);
    if (!fingerprint) return;
    for (const observation of runningTaskObservations.values()) {
      if (observation.fingerprint !== fingerprint) continue;
      if (
        Date.parse(record.at) <
        observation.startedAt - TASK_EVENT_TOLERANCE_MS
      )
        continue;
      if (observation.candidates.length >= MAX_TASK_CANDIDATES)
        observation.ambiguous = true;
      else if (
        !observation.candidates.some((candidate) => candidate.record === record)
      )
        observation.candidates.push({ terminal, record });
    }
  };
  let disposed = false;
  const debugFailed = () => failedDebugSessions.size > 0;
  const taskFailed = () => failedTasks.size > 0;
  function terminalCwdRestriction(cwd) {
    if (!cwd) return "cwd_unavailable";
    if (isProtectedUri(cwd)) return "protected_path";
    if (!vscode.workspace.getWorkspaceFolder(cwd)) return "outside_workspace";
    return null;
  }
  const shareableTerminalCwd = (cwd) => terminalCwdRestriction(cwd) === null;
  function reportTerminalSkip(terminal, reason) {
    if (terminalSkipReasons.get(terminal) === reason) return;
    terminalSkipReasons.set(terminal, reason);
    // 명령과 작업 경로 등 수강생 정보는 진단 로그에 남기지 않는다.
    logger("warn", "terminal_execution_skipped", undefined, { reason });
  }
  function isTrackableTerminal(terminal) {
    if (!terminal || terminal.exitStatus) return false;
    const options = terminal.creationOptions;
    if (options?.hideFromUser || options?.isFeatureTerminal || options?.pty)
      return false;
    return true;
  }
  // 기존 터미널도 연동 이후 실행되는 명령은 수집할 수 있다.
  // 통합 스크립트 준비 중인 신규 터미널은 실패로 표시하지 않는다.
  const terminalCoverage = () => {
    const availableTerminals = (vscode.window.terminals ?? []).filter(
      isTrackableTerminal,
    );
    if (!availableTerminals.length) return "none";
    let pending = false;
    for (const terminal of availableTerminals) {
      if (
        typeof vscode.window.onDidStartTerminalShellExecution !== "function" ||
        typeof vscode.window.onDidEndTerminalShellExecution !== "function" ||
        unavailableTerminals.has(terminal)
      )
        return "partial";
      const hasIntegration = Boolean(
        terminal.shellIntegration ||
          observedTerminalIntegrations.has(terminal),
      );
      const cwd =
        terminal.shellIntegration?.cwd ?? observedTerminalCwds.get(terminal);
      if ((!hasIntegration || !cwd) && pendingTerminalIntegrations.has(terminal)) {
        pending = true;
        continue;
      }
      if (!hasIntegration || !shareableTerminalCwd(cwd)) return "partial";
    }
    return pending ? "unknown" : "integrated";
  };
  function terminalStatusChanged() {
    onRuntimeStatusChange();
    onTerminalChanged();
  }
  function cancelTerminalIntegrationWait(terminal) {
    clearTimeout(pendingTerminalIntegrations.get(terminal));
    pendingTerminalIntegrations.delete(terminal);
  }
  function waitForTerminalIntegration(terminal) {
    cancelTerminalIntegrationWait(terminal);
    if (!isTrackableTerminal(terminal)) return;
    if (terminal.shellIntegration) observedTerminalIntegrations.add(terminal);
    if (shareableTerminalCwd(terminal.shellIntegration?.cwd)) {
      observedTerminalCwds.set(terminal, terminal.shellIntegration.cwd);
    } else if (!terminal.shellIntegration?.cwd) {
      const timer = setTimeout(() => {
        pendingTerminalIntegrations.delete(terminal);
        if (!disposed && (vscode.window.terminals ?? []).includes(terminal))
          terminalStatusChanged();
      }, 5000);
      timer.unref?.();
      pendingTerminalIntegrations.set(terminal, timer);
    }
    terminalStatusChanged();
  }
  const hasRuntimeError = () =>
    debugFailed() ||
    taskFailed() ||
    terminalTargets.size > 0 ||
    closedTerminalTargets.size > 0;
  const listen = (event, callback) => {
    if (typeof event === "function") subscriptions.push(event(callback));
  };
  // 지원 여부와 실제 명령 이벤트를 구분하여 진단한다.
  if (
    typeof vscode.window.onDidStartTerminalShellExecution !== "function" ||
    typeof vscode.window.onDidEndTerminalShellExecution !== "function"
  )
    logger("warn", "terminal_execution_api_unavailable");
  // 대시보드용 터미널 출력 외에 Agent 전용 이력은 추가로 저장하지 않는다.
  for (const terminal of vscode.window.terminals ?? []) {
    if (terminal.shellIntegration) observedTerminalIntegrations.add(terminal);
    if (shareableTerminalCwd(terminal.shellIntegration?.cwd))
      observedTerminalCwds.set(terminal, terminal.shellIntegration.cwd);
  }
  listen(vscode.window.onDidStartTerminalShellExecution, (event) => {
    const cwd =
      event.execution.cwd ??
      event.shellIntegration?.cwd ??
      event.terminal.shellIntegration?.cwd ??
      observedTerminalCwds.get(event.terminal);
    if (disposed || !canCollect()) return;
    cancelTerminalIntegrationWait(event.terminal);
    const restriction = terminalCwdRestriction(cwd);
    if (restriction) {
      reportTerminalSkip(event.terminal, restriction);
      observedTerminalCwds.delete(event.terminal);
      unavailableTerminals.set(event.terminal, "cwd");
      terminals.delete(event.terminal);
      terminalHistory.delete(event.terminal);
      terminalStatusChanged();
      return;
    }
    terminalSkipReasons.delete(event.terminal);
    observedTerminalIntegrations.add(event.terminal);
    observedTerminalCwds.set(event.terminal, cwd);
    if (unavailableTerminals.get(event.terminal) !== "output")
      unavailableTerminals.delete(event.terminal);
    const shellPath = event.terminal.creationOptions?.shellPath ?? "";
    const record = {
      executionId: randomUUID(),
      command: commandText(event.execution.commandLine?.value),
      cwd: clean(cwd.fsPath ?? cwd.path ?? ""),
      shellName: clean(event.terminal.name),
      powerShell:
        /powershell|pwsh/i.test(event.terminal.name) ||
        /(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(shellPath),
      at: new Date().toISOString(),
      exitCode: null,
      output: "",
    };
    executionWorkingDirectories.set(record, cwd.fsPath ?? cwd.path);
    executionFingerprints.set(
      record,
      commandFingerprint(
        cwd.fsPath ?? cwd.path,
        event.execution.commandLine?.value,
      ),
    );
    observeTerminalForTasks(event.terminal, record);

    let history = terminalHistory.get(event.terminal);
    if (!history) {
      history = { id: randomUUID(), records: [] };
      terminalHistory.set(event.terminal, history);
    }
    const clearsScreen = /^\s*(?:clear|cls|Clear-Host)\s*$/i.test(
      record.command,
    );
    if (clearsScreen) {
      for (const previous of history.records) {
        const prefix =
          /(?:^|\n)(\([\w. -]+\))[ \t]*(?:PS [^\r\n>]+>[ \t]*)?\s*$/.exec(
            dashboardTerminalOutput(previous),
          );
        if (prefix) history.environmentPrefix = `${prefix[1]} `;
      }
      history.records.length = 0;
      history.truncated = false;
    } else {
      history.records.push(record);
    }
    if (history.records.length > 100) {
      history.records.shift();
      history.truncated = true;
    }
    terminals.set(event.terminal, record);
    executions.set(event.execution, record);
    executionHistories.set(record, history);
    // 종료 이벤트보다 스트림 수신 완료가 늦을 수 있어 즉시 읽는다.
    const reader = {
      done: false,
      failed: false,
      truncated: false,
      analysis: collectAnalysisDetails ? createTerminalOutputCapture() : null,
    };
    outputReads.set(record, reader);
    reader.promise = (async () => {
      try {
        for await (const chunk of event.execution.read()) {
          if (disposed || !canCollect() || !shareableTerminalCwd(cwd)) break;
          reader.analysis?.append(chunk);
          const combined = record.output + String(chunk);
          reader.truncated ||= combined.length > 24000;
          const nextOutput = combined.slice(-24000);
          if (nextOutput !== record.output) {
            record.output = nextOutput;
            if (terminalHistory.get(event.terminal) === history && canCollect())
              onTerminalChanged();
          }
        }
      } catch {
        reader.failed = true;
        if (
          !disposed &&
          canCollect() &&
          terminals.get(event.terminal) === record
        ) {
          reportTerminalSkip(event.terminal, "output_stream_failed");
          unavailableTerminals.set(event.terminal, "output");
          terminalStatusChanged();
        }
      } finally {
        if (
          !reader.failed &&
          !disposed &&
          canCollect() &&
          terminals.get(event.terminal) === record &&
          unavailableTerminals.get(event.terminal) === "output"
        ) {
          // 수신 스트림이 실제로 복구된 이후에만 실패 상태를 제거한다.
          unavailableTerminals.delete(event.terminal);
          terminalStatusChanged();
        }
        record.output = dashboardTerminalOutput(record);
        reader.done = true;
        if (
          !disposed &&
          terminalHistory.get(event.terminal) === history &&
          canCollect()
        )
          onTerminalChanged();
      }
    })();
    logger(
      observedTerminalExecutions.has(event.terminal) ? "debug" : "info",
      "terminal_execution_started",
    );
    observedTerminalExecutions.add(event.terminal);
    onRuntimeStatusChange();
    onTerminalChanged();
  });
  listen(vscode.window.onDidEndTerminalShellExecution, (event) => {
    if (disposed || !canCollect()) return;
    const record = executions.get(event.execution);
    if (
      !record ||
      record.ended ||
      terminalHistory.get(event.terminal) !== executionHistories.get(record)
    )
      return;
    logger("debug", "terminal_execution_ended", undefined, {
      exitCodeKnown: Number.isInteger(event.exitCode),
    });
    if (record) {
      record.ended = true;
      record.endedAt = new Date().toISOString();
      record.exitCode = event.exitCode ?? null;
      record.command = commandText(event.execution.commandLine?.value);
      executionFingerprints.set(
        record,
        commandFingerprint(
          executionWorkingDirectories.get(record),
          event.execution.commandLine?.value,
        ),
      );
    }
    observeTerminalForTasks(event.terminal, record);
    const classifyExecution = () => {
      if (
        disposed ||
        !canCollect() ||
        terminalHistory.get(event.terminal) !== executionHistories.get(record)
      )
        return;

      // 종료 코드와 오류 문구는 자동 수집 후보를 찾는 신호일 뿐이다.
      const failedExit =
        Number.isInteger(record.exitCode) && record.exitCode !== 0;
      const outputHint =
        terminalErrorLines(analysisTerminalOutput(record).output).length > 0;
      const fingerprint = executionFingerprints.get(record);
      const targets = terminalTargets.get(event.terminal) ?? new Map();
      if (failedExit || outputHint) {
        const targetKey = fingerprint ?? record.executionId;
        if (!fingerprint) unfingerprintedTerminalTargetKeys.add(targetKey);
        const target = {
          id: record.executionId,
          kind: "terminal_error",
          executionId: record.executionId,
        };
        targets.set(targetKey, target);
        terminalTargets.set(event.terminal, targets);
        // 같은 실행의 관찰만 고정하고 원인의 판단은 Agent와 검증 모델에 맡긴다.
        onTerminalError({
          exitCode: record.exitCode,
          terminalCapture: captureDashboardTerminals(event.terminal, record),
          capturedAt: record.endedAt,
          target,
        });
      } else if (record.exitCode === 0) {
        if (fingerprint) {
          targets.delete(fingerprint);
          closedTerminalTargets.delete(fingerprint);
        }
        for (const key of [...targets.keys()]) {
          if (unfingerprintedTerminalTargetKeys.delete(key))
            targets.delete(key);
        }
        if (!targets.size) terminalTargets.delete(event.terminal);
      }
      onRuntimeStatusChange();
      onTerminalChanged();
      return failedExit || outputHint;
    };
    const reader = outputReads.get(record);
    const candidateDetected = classifyExecution();
    if (!candidateDetected && reader && !reader.done) {
      // 늦게 도착하는 출력도 확인하되 후속 실행의 상태를 덮어쓰지 않는다.
      void reader.promise.then(() => {
        if (
          terminals.get(event.terminal) === record &&
          terminalErrorLines(analysisTerminalOutput(record).output).length
        )
          classifyExecution();
      });
    }
  });
  listen(vscode.window.onDidOpenTerminal, waitForTerminalIntegration);
  listen(
    vscode.window.onDidChangeTerminalShellIntegration,
    ({ terminal, shellIntegration }) => {
      const integration = shellIntegration ?? terminal.shellIntegration;
      if (integration) observedTerminalIntegrations.add(terminal);
      else observedTerminalIntegrations.delete(terminal);
      if (integration?.cwd) {
        cancelTerminalIntegrationWait(terminal);
        if (shareableTerminalCwd(integration.cwd)) {
          observedTerminalCwds.set(terminal, integration.cwd);
          if (unavailableTerminals.get(terminal) === "cwd")
            unavailableTerminals.delete(terminal);
        } else {
          observedTerminalCwds.delete(terminal);
        }
      } else if (!integration) {
        observedTerminalCwds.delete(terminal);
      }
      terminalStatusChanged();
    },
  );
  listen(vscode.window.onDidCloseTerminal, (terminal) => {
    terminals.delete(terminal);
    terminalHistory.delete(terminal);
    unavailableTerminals.delete(terminal);
    observedTerminalCwds.delete(terminal);
    observedTerminalIntegrations.delete(terminal);
    for (const [key, target] of terminalTargets.get(terminal)?.entries() ??
      []) {
      if (!unfingerprintedTerminalTargetKeys.delete(key))
        closedTerminalTargets.set(key, target);
    }
    terminalTargets.delete(terminal);
    cancelTerminalIntegrationWait(terminal);
    onRuntimeStatusChange();
    onTerminalChanged();
  });
  // 디버거 출력 이력 대신 문서화된 예외 설명만 보존한다.
  if (typeof vscode.debug.registerDebugAdapterTrackerFactory === "function")
    subscriptions.push(
      vscode.debug.registerDebugAdapterTrackerFactory("*", {
        createDebugAdapterTracker(session) {
          if (
            !session.workspaceFolder ||
            !canCollect() ||
            !vscode.workspace.getWorkspaceFolder(session.workspaceFolder.uri)
          )
            return undefined;

          const sessionKey = session.id ?? session;
          const clearFailure = () => {
            if (failedDebugSessions.delete(sessionKey)) onRuntimeStatusChange();
          };
          return {
            onDidSendMessage(message) {
              if (disposed || message.type !== "event") return;
              if (
                message.event === "stopped" &&
                message.body?.reason === "exception"
              ) {
                if (!failedDebugSessions.has(sessionKey)) {
                  const target = {
                    id: randomUUID(),
                    kind: "debug_error",
                    ...(collectAnalysisDetails
                      ? {
                          description: clean(message.body.description).slice(
                            0,
                            2000,
                          ),
                          message: clean(message.body.text).slice(0, 2000),
                        }
                      : {}),
                  };
                  failedDebugSessions.set(sessionKey, target);
                  onRuntimeStatusChange();
                  onDebugError(target);
                }
              } else if (
                ["continued", "terminated", "exited"].includes(message.event)
              )
                clearFailure();
            },
            onExit: clearFailure,
          };
        },
      }),
    );
  listen(vscode.debug.onDidTerminateDebugSession, (session) => {
    if (failedDebugSessions.delete(session.id ?? session))
      onRuntimeStatusChange();
  });

  const workspaceTask = (task) =>
    task &&
    ((task.scope != null && task.scope === vscode.TaskScope?.Workspace) ||
      (task.scope?.uri && vscode.workspace.getWorkspaceFolder(task.scope.uri)));
  const taskKey = (task) =>
    createHash("sha256")
      .update(
        JSON.stringify([
          task.scope?.uri?.toString() ?? task.scope,
          task.source,
          task.name,
          task.definition?.type,
        ]),
      )
      .digest("hex");
  listen(vscode.tasks?.onDidStartTaskProcess, (event) => {
    const task = event.execution?.task;
    if (!canCollect() || !workspaceTask(task)) return;
    const shell = task.execution;

    const fingerprint = commandFingerprint(
      shell?.options?.cwd,
      shell?.commandLine,
    );
    if (collectAnalysisDetails && fingerprint) {
      const startedAt = Date.now();
      const observation = {
        fingerprint,
        startedAt,
        candidates: [],
        ambiguous: false,
      };
      for (const other of runningTaskObservations.values()) {
        if (other.fingerprint === fingerprint)
          other.ambiguous = observation.ambiguous = true;
      }
      runningTaskObservations.set(event.execution, observation);

      for (const [terminal, record] of terminals)
        if (
          !record.ended &&
          Date.parse(record.at) >= startedAt - TASK_EVENT_TOLERANCE_MS
        )
          observeTerminalForTasks(terminal, record);
    }
    onRuntimeStatusChange();
  });
  listen(vscode.tasks?.onDidEndTaskProcess, (event) => {
    const observation = runningTaskObservations.get(event.execution);
    runningTaskObservations.delete(event.execution);
    if (!canCollect() || !workspaceTask(event.execution?.task)) return;
    const task = taskKey(event.execution.task);
    const failed = Number.isInteger(event.exitCode) && event.exitCode !== 0;
    if (failed) {
      const target = {
        id: randomUUID(),
        kind: "task_error",
        ...(collectAnalysisDetails
          ? { name: clean(event.execution.task.name).slice(0, 200) }
          : {}),
        exitCode: event.exitCode,
      };
      const candidate =
        !observation?.ambiguous && observation?.candidates.length === 1
          ? observation.candidates[0]
          : null;
      const matched =
        candidate &&
        executionFingerprints.get(candidate.record) ===
          observation.fingerprint &&
        candidate.record.ended &&
        candidate.record.exitCode === event.exitCode &&
        Date.parse(candidate.record.endedAt) <= Date.now() &&
        Date.now() - Date.parse(candidate.record.endedAt) <=
          TASK_EVENT_TOLERANCE_MS;
      if (matched) {
        target.relatedExecutionId = candidate.record.executionId;
        target.terminalAssociation = "matched_command_cwd_time_exit";
      }
      failedTasks.set(task, target);
      onRuntimeStatusChange();
      onTaskError({
        exitCode: event.exitCode,
        target,
        ...(matched
          ? {
              terminalCapture: captureDashboardTerminals(
                candidate.terminal,
                candidate.record,
              ),
            }
          : {}),
      });
    } else if (event.exitCode === 0) {
      failedTasks.delete(task);
      onRuntimeStatusChange();
    }
  });
  listen(vscode.tasks?.onDidEndTask, (event) =>
    runningTaskObservations.delete(event.execution),
  );
  // 대시보드 캐시와 Agent 실시간 조회를 분리한다.
  const sourceCache = new WeakMap(),
    notebookCache = new WeakMap(),
    terminalOutputCache = new WeakMap();

  const closedSourceCache = new Map();
  const notebookIdentities = new WeakMap();
  const fullReads = new Map();

  function notebookVersion(notebook) {
    if (!notebookIdentities.has(notebook))
      notebookIdentities.set(notebook, randomUUID());
    return createHash("sha256")
      .update(
        JSON.stringify([
          notebookIdentities.get(notebook),
          notebook.version,
          ...notebook
            .getCells()
            .map((cell) => cell.document.version ?? cell.document.getText()),
        ]),
      )
      .digest("hex");
  }

  function fullChunk(args, content, format, uri, contentVersion, knownVersion) {
    const version =
      knownVersion ?? createHash("sha256").update(content).digest("hex");
    const result = dashboardSourceChunk(
      args,
      content,
      format,
      version,
      contentVersion ?? version,
    );
    if (result.nextOffset !== null) {
      // 전송 중 동일 버전의 본문을 재사용하고 마지막 조각 또는 만료 시 해제한다.
      const key = JSON.stringify([args.file, version]);
      if (!fullReads.has(key) && fullReads.size >= 4) {
        const oldest = fullReads.keys().next().value;
        clearTimeout(fullReads.get(oldest).timer);
        fullReads.delete(oldest);
      }
      clearTimeout(fullReads.get(key)?.timer);
      const timer = setTimeout(() => fullReads.delete(key), 120000);
      timer.unref?.();
      fullReads.set(key, {
        content,
        format,
        uri,
        contentVersion: contentVersion ?? version,
        timer,
      });
    } else {
      const key = JSON.stringify([args.file, version]);
      clearTimeout(fullReads.get(key)?.timer);
      fullReads.delete(key);
    }
    return result;
  }
  let closedSourceBytes = 0;
  function clearClosedSources() {
    closedSourceCache.clear();
    closedSourceBytes = 0;
  }
  const diagnosisListings = new Map();
  let projectPage = null,
    projectGeneration = 0;
  let fileChangeGeneration = 0;
  const getProjectGeneration = () => projectGeneration;
  function invalidateClosedSources(uri) {
    const path = uri.toString().replace(/\/$/, "");
    for (const [key, entry] of closedSourceCache) {
      const cachedPath = JSON.parse(key)[0];
      if (cachedPath !== path && !cachedPath.startsWith(`${path}/`)) continue;
      closedSourceBytes -= entry.cacheBytes;
      closedSourceCache.delete(key);
    }
  }
  const invalidateProject = (uris) => {
    fileChangeGeneration++;
    projectGeneration++;
    projectPage = null;
    // 구조 재탐색은 유지하되 관련 없는 파일의 본문 캐시는 보존한다.
    if (uris?.length) {
      for (const uri of uris) invalidateClosedSources(uri);
    } else clearClosedSources();
  };
  const watcher = vscode.workspace.createFileSystemWatcher?.(
    "**/*",
    false,
    false,
    false,
  );
  if (watcher) {
    subscriptions.push(watcher);
    listen(watcher.onDidCreate, (uri) => {
      if (!relativeFile(uri)) return;
      invalidateProject([uri]);
      onWorkspaceStructureChanged(uri, false);
    });
    listen(watcher.onDidDelete, (uri) => {
      if (!relativeFile(uri)) return;
      invalidateProject([uri]);
      onWorkspaceStructureChanged(uri, true);
    });

    listen(watcher.onDidChange, (uri) => {
      const file = relativeFile(uri);
      if (!file) return;
      fileChangeGeneration++;
      invalidateClosedSources(uri);
      onWorkspaceFileChanged(file);
    });
  }
  // VS Code 파일 작업은 파일 시스템 감시 이벤트보다 먼저 도착할 수 있다.
  listen(vscode.workspace.onDidCreateFiles, (event) =>
    invalidateProject(event?.files),
  );
  listen(vscode.workspace.onDidDeleteFiles, (event) =>
    invalidateProject(event?.files),
  );
  listen(vscode.workspace.onDidRenameFiles, (event) =>
    invalidateProject(
      event?.files?.flatMap(({ oldUri, newUri }) => [oldUri, newUri]),
    ),
  );
  listen(vscode.workspace.onDidChangeWorkspaceFolders, () => {
    invalidateProject();
  });
  async function dashboardProjectFolders(
    signal,
    onProgress = () => {},
    maxFolders = Infinity,
  ) {
    const folders = [];
    let limited = false;
    if (!vscode.workspace.fs.readDirectory) return { folders, limited };
    const pending = [...(vscode.workspace.workspaceFolders ?? [])].map(
      (folder) => folder.uri,
    );
    // 빈 폴더도 표시하되 심볼릭 링크 및 제외 경로는 탐색하지 않는다.
    while (pending.length) {
      signal?.throwIfAborted();
      const directory = pending.pop();
      try {
        if (
          (await vscode.workspace.fs.stat(directory)).type !==
          vscode.FileType.Directory
        )
          continue;
        const entries = await vscode.workspace.fs.readDirectory(directory);
        signal?.throwIfAborted();
        for (const [name, type] of entries) {
          if (
            type !== vscode.FileType.Directory ||
            name === ".ipynb_checkpoints"
          )
            continue;
          const uri = vscode.Uri.joinPath(directory, name);
          const file = relativeFile(uri);
          if (!file) continue;
          if (folders.length >= maxFolders) return { folders, limited: true };
          folders.push(file);
          onProgress([file]);
          pending.push(uri);
        }
      } catch {
        limited = true;
      }
    }
    return { folders, limited };
  }
  function versionedResult(cache, document, key, build) {
    if (!Number.isInteger(document?.version)) return build();
    let entry = cache.get(document);
    if (!entry || entry.version !== document.version) {
      entry = { version: document.version, values: new Map() };
      cache.set(document, entry);
    }
    if (!entry.values.has(key)) {
      if (entry.values.size >= 32) entry.values.clear();
      entry.values.set(key, build());
    }
    return entry.values.get(key);
  }
  let dashboardDiagnostics;
  let diagnosticNotebookScope;
  function dashboardDiagnosticItems(changedUris) {
    const notebookLocations = notebookLocationsForWorkspace();
    const notebookScope = JSON.stringify(
      [...notebookLocations].map(([uri, location]) => [
        uri,
        location.uri.toString(),
        location.cellIndex,
      ]),
    );
    const readItems = (uri, entries) =>
      diagnosticsForWorkspace(
        fileName,
        [[uri, entries]],
        true,
        notebookLocations,
      );
    // 셀 위치의 변경은 다른 진단에도 영향을 주므로 매핑이 바뀌면 전체를 다시 읽는다.
    if (
      !dashboardDiagnostics ||
      notebookScope !== diagnosticNotebookScope ||
      !Array.isArray(changedUris)
    ) {
      dashboardDiagnostics = new Map(
        vscode.languages
          .getDiagnostics()
          .map(([uri, entries]) => [uri.toString(), readItems(uri, entries)]),
      );
      diagnosticNotebookScope = notebookScope;
    } else {
      for (const uri of changedUris) {
        const items = readItems(uri, vscode.languages.getDiagnostics(uri));
        if (items.length) dashboardDiagnostics.set(uri.toString(), items);
        else dashboardDiagnostics.delete(uri.toString());
      }
    }
    return [...dashboardDiagnostics.values()].flat();
  }
  function dashboardTerminalOutput(record) {
    const cached = terminalOutputCache.get(record);
    if (cached?.raw === record.output) return cached.value;
    const value = clean(
      record.output
        .replace(
          /(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/g,
          "",
        )
        .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*(?:[@-~]|$)|\x1b[ -/]*[0-~]/g, "")
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ""),
    );
    terminalOutputCache.set(record, { raw: record.output, value });
    return value;
  }
  // AI 근거만 별도 선택하며 대시보드의 터미널 표시에는 영향을 주지 않는다.
  function analysisTerminalOutput(record) {
    const reader = outputReads.get(record);
    const captured = reader?.analysis?.snapshot();
    const cleaned = captured
      ? dashboardTerminalOutput({ output: captured.output })
      : dashboardTerminalOutput(record);
    const selected = compactTerminalOutput(cleaned, 8000);
    return {
      output: selected.output,
      truncated: Boolean(
        captured?.truncated || selected.truncated || reader?.truncated,
      ),
    };
  }
  // 이벤트 당시 터미널 목록·출력을 고정하며 이미 종료된 명령의 스트림만 추가 수신한다.

  function captureDashboardTerminals(
    priorityTerminal = null,
    failedExecution = null,
  ) {
    const coverage = terminalCoverage();
    const entries = [...terminals.entries()]
      .sort(
        (a, b) =>
          Number(b[0] === priorityTerminal) -
            Number(a[0] === priorityTerminal) || b[1].at.localeCompare(a[1].at),
      )
      .slice(0, 6);
    const pending = new Map();
    const readers = new Set();
    let partialAtEvent = false;
    const freeze = (record) => {
      const frozen = { ...record };
      const reader = outputReads.get(record);
      if (reader) {
        partialAtEvent ||= reader.failed || reader.truncated;
        if (record.ended) readers.add(reader);
      }
      if (record.ended && reader && !reader.done)
        pending.set(frozen, { record, reader });
      return frozen;
    };
    const histories = entries.map(([terminal, latest]) => {
      const history = terminalHistory.get(terminal);
      const records = history.records.map(freeze);
      return {
        id: history.id,
        environmentPrefix: history.environmentPrefix,
        truncated: history.truncated,
        records,
        latest: records[history.records.indexOf(latest)] ?? freeze(latest),
      };
    });
    // 실패한 명령의 출력을 후속 명령과 분리하여 고정한다.

    const frozenFailure = failedExecution ? freeze(failedExecution) : null;
    const renderErrorExecution = () => {
      if (!frozenFailure) return null;
      const selected = analysisTerminalOutput(failedExecution);
      return {
        executionId: frozenFailure.executionId,
        command: frozenFailure.command,
        cwd: frozenFailure.cwd,
        at: frozenFailure.endedAt,
        exitCode: frozenFailure.exitCode,
        output: selected.output,
        truncated: Boolean(
          selected.truncated ||
          outputReads.get(failedExecution)?.failed ||
          !outputReads.get(failedExecution)?.done,
        ),
        outputIncomplete: Boolean(
          outputReads.get(failedExecution)?.failed ||
          !outputReads.get(failedExecution)?.done,
        ),
      };
    };
    const render = () =>
      histories.map((history) => renderTerminalHistory(history));
    const initial = render();
    const result = () => {
      const currentCoverage = terminalCoverage();
      return {
        records: render(),
        errorExecution: renderErrorExecution(),
        coverage: currentCoverage,
        partial:
          currentCoverage === "partial" ||
          partialAtEvent ||
          terminalsAtLimit ||
          histories.some((history) => history.truncated) ||
          [...readers].some((reader) => reader.failed || reader.truncated) ||
          [...pending.values()].some(({ reader }) => !reader.done),
      };
    };
    const terminalsAtLimit = terminals.size > 6;
    return {
      initial,
      initialErrorExecution: renderErrorExecution(),
      coverage,
      async complete(signal) {
        if (pending.size) {
          let timeout, onAbort;
          try {
            await Promise.race([
              Promise.all(
                [...pending.values()].map(({ reader }) => reader.promise),
              ),
              new Promise((resolve) => {
                timeout = setTimeout(resolve, 3000);
                onAbort = resolve;
                if (signal?.aborted) resolve();
                else signal?.addEventListener("abort", onAbort, { once: true });
              }),
            ]);
          } finally {
            clearTimeout(timeout);
            if (onAbort) signal?.removeEventListener("abort", onAbort);
          }
          for (const [frozen, { record }] of pending)
            frozen.output = record.output;
        }
        return result();
      },
    };
  }
  function renderTerminalHistory(history) {
    const { records, latest } = history;
    let transcript = "";
    let environmentPrefix = history.environmentPrefix ?? "";
    for (const record of records) {
      const output = dashboardTerminalOutput(record).replace(/\r\n?/g, "\n");
      const powerShell = record.powerShell;
      const directory = record.cwd.replace(/^[a-z]:/, (drive) =>
        drive.toUpperCase(),
      );
      const prompt = directory ? `${powerShell ? "PS " : ""}${directory}>` : "";
      const trailing =
        powerShell && record.ended
          ? /(?:^|\n)(\([\w. -]+\))[ \t]*(?:PS [^\r\n>]+>[ \t]*)?\s*$/.exec(
              output,
            )
          : null;
      if (trailing) environmentPrefix = `${trailing[1]} `;
      const body = trailing ? output.slice(0, trailing.index) : output;

      const firstLine = body.split("\n", 1)[0];
      const includesCommand = Boolean(
        prompt &&
        record.command &&
        firstLine.endsWith(`${prompt} ${record.command}`),
      );
      transcript += includesCommand
        ? ""
        : `${environmentPrefix}${prompt}${prompt ? " " : ""}${record.command}\n`;
      transcript += body + (body.endsWith("\n") || !body ? "" : "\n");
      if (record === latest && trailing)
        transcript += `${environmentPrefix}${prompt} `;
    }
    if (!records.length) {
      const powerShell = latest.powerShell;
      const directory = latest.cwd.replace(/^[a-z]:/, (drive) =>
        drive.toUpperCase(),
      );
      const prefix = powerShell
        ? /(?:^|\n)(\([\w. -]+\))[ \t]*(?:PS [^\r\n>]+>[ \t]*)?\s*$/.exec(
            dashboardTerminalOutput(latest),
          )
        : null;
      transcript = `${powerShell ? (prefix ? prefix[1] + " " : environmentPrefix) : ""}${directory ? `${powerShell ? "PS " : ""}${directory}> ` : ""}`;
    }
    history.truncated ||= transcript.length > 24000;
    return {
      executionId: history.id,
      command: "",
      cwd: latest.cwd,
      shellName: latest.shellName,
      at: latest.at,
      exitCode: latest.exitCode,
      output: transcript.slice(-24000),
      transcript: true,
    };
  }
  function terminalRecords() {
    return [...terminals.values()]
      .sort((first, second) => second.at.localeCompare(first.at))
      .slice(0, 6);
  }
  function diagnostics(dashboard) {
    return diagnosticsForWorkspace(fileName, undefined, dashboard);
  }
  function currentEditor(dashboard) {
    const editor = vscode.window.activeTextEditor;
    return {
      file: dashboard ? relativeFile(activeUri()) : fileName(activeUri()),
      ...(dashboard ? {} : { language: editor?.document.languageId ?? null }),
      line:
        editor?.selection?.active?.line != null
          ? editor.selection.active.line + 1
          : null,
      ...(dashboard
        ? {}
        : {
            column:
              editor?.selection?.active?.character != null
                ? editor.selection.active.character + 1
                : null,
          }),
    };
  }
  function diagnosticResult(
    args = {},
    { dashboard = false, detectErrors = false, changedUris } = {},
  ) {
    if (disposed || !canCollect()) throw Error("Workspace unavailable");
    const items = (
      dashboard && detectErrors
        ? dashboardDiagnosticItems(changedUris)
        : diagnostics(dashboard)
    )
      .filter((item) => !args.file || item.file === args.file)
      .sort(
        (a, b) =>
          Number(b.severity === "errors") - Number(a.severity === "errors"),
      );
    const offset = args.offset ?? 0,
      pageSize = dashboard ? 100 : 30;
    return {
      items: items.slice(offset, offset + pageSize).map((item) => ({
        ...item,
        diagnosticId: diagnosticId(item),
        message: item.message.slice(0, dashboard ? 4000 : 500),
        ...(item.message.length > (dashboard ? 4000 : 500)
          ? { messageTruncated: true }
          : {}),
      })),
      counts: items.reduce(
        (counts, item) => {
          if (!dashboard || item.severity === "errors") counts[item.severity]++;
          return counts;
        },
        dashboard
          ? { errors: 0 }
          : { errors: 0, warnings: 0, information: 0, hints: 0 },
      ),
      nextOffset: offset + pageSize < items.length ? offset + pageSize : null,
      truncated: offset + pageSize < items.length,
      ...(dashboard && detectErrors
        ? {
            errorKeys: items
              .filter((item) => item.severity === "errors")
              .map((item) => ({
                file: item.file,
                item: { ...item, diagnosticId: diagnosticId(item) },
                key: diagnosticId(item),
              })),
          }
        : {}),
    };
  }
  async function invoke(
    name,
    args,
    signal,
    {
      dashboard = false,
      diagnosis = false,
      diagnosisCaptureId,
      changedUris,
      detectErrors = false,
      capturedBefore,
      fullSource = false,
      notebookErrorCells = [],
      skipProjectFolders = false,
      onProjectProgress = () => {},
    } = {},
  ) {
    signal?.throwIfAborted();
    if (disposed || !canCollect()) throw Error("Workspace unavailable");
    const extendedNotebookPage =
      dashboard &&
      [
        "get_notebook_cells",
        "get_notebook_execution",
        "find_workspace_files",
      ].includes(name) &&
      Number.isSafeInteger(args?.offset) &&
      args.offset > 2000 &&
      validateCall(name, { ...args, offset: 0 });
    if (
      !validateCall(name, args) &&
      !extendedNotebookPage &&
      !(dashboard && fullSource && validateDashboardSourceCall(name, args))
    )
      throw Error("Invalid tool or arguments");
    switch (name) {
      case "get_workspace_info":
        return {
          ...(dashboard ? {} : { trusted: true }),
          folders: (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
            name: clean(folder.name),
            ...(dashboard ? {} : { index: folder.index }),
          })),
        };
      case "get_active_document":
        return currentEditor(dashboard);
      case "get_open_documents":
        return {
          tabs: [
            ...new Set([fileName(activeUri()), ...openFiles()].filter(Boolean)),
          ],
          ...(dashboard
            ? {}
            : {
                documents: vscode.workspace.textDocuments
                  .filter((doc) => fileName(doc.uri))
                  .slice(0, 100)
                  .map((doc) => ({
                    file: fileName(doc.uri),
                    language: doc.languageId,
                    dirty: doc.isDirty,
                    lines: doc.lineCount,
                  })),
                notebooks: (vscode.workspace.notebookDocuments ?? [])
                  .map((doc) => fileName(doc.uri))
                  .filter(Boolean),
              }),
        };
      case "find_workspace_files": {
        if (diagnosis) {
          // 중단된 요청의 캐시만 정리하며 진행 중인 전체 수집 시간은 제한하지 않는다.
          for (const [id, listing] of diagnosisListings)
            if (Date.now() - listing.lastAccess > 600_000)
              diagnosisListings.delete(id);
        }
        const useCache = dashboard && watcher && !diagnosis;
        const generation = projectGeneration;

        const offset = args.offset ?? 0;
        let listing =
          diagnosis && offset > 0
            ? diagnosisListings.get(diagnosisCaptureId)
            : useCache && projectPage && Date.now() - projectPage.at < 30000
              ? projectPage
              : null;
        if (diagnosis && offset > 0 && !listing)
          throw Error("Diagnosis file listing expired");
        if (!listing) {
          const result = await listFiles(signal, dashboard);
          listing = {
            at: Date.now(),
            files: result.files.sort((a, b) =>
              relativeFile(a).localeCompare(relativeFile(b)),
            ),
            searchLimited: result.searchLimited,
            generation,
          };
          if (diagnosis) {
            diagnosisListings.set(diagnosisCaptureId, listing);
          }
          if (useCache && generation === projectGeneration)
            projectPage = listing;
        }
        if (diagnosis) listing.lastAccess = Date.now();
        const { files, searchLimited } = listing;
        const pageSize = diagnosis ? 20 : dashboard ? 400 : 200;
        const page = [];
        let verificationIncomplete = false;

        const candidates = files.slice(offset, offset + pageSize);
        for (let index = 0; index < candidates.length; index += 8) {
          signal?.throwIfAborted();
          const verified = await Promise.all(
            candidates.slice(index, index + 8).map(async (uri) => {
              try {
                return (await verifiedFile(uri)) ? relativeFile(uri) : null;
              } catch {
                verificationIncomplete = true;
                return null;
              }
            }),
          );
          const verifiedPaths = verified.filter(Boolean);
          page.push(...verifiedPaths);
          if (dashboard) onProjectProgress(verifiedPaths);
        }
        let directoryListing = null;
        if (dashboard && (diagnosis || offset === 0) && !skipProjectFolders) {
          directoryListing = diagnosis
            ? listing.directoryListing
            : useCache && projectPage?.files === files
              ? projectPage.directoryListing
              : null;
          if (!directoryListing) {
            directoryListing = await dashboardProjectFolders(
              signal,
              undefined,
              Infinity,
            );
            if (diagnosis) {
              directoryListing.folders.sort();
              listing.directoryListing = directoryListing;
            }
            if (
              useCache &&
              projectPage?.files === files &&
              !directoryListing.limited
            )
              projectPage.directoryListing = directoryListing;
          }
        }
        const nextOffset =
          offset + pageSize <
          Math.max(
            files.length,
            diagnosis ? (directoryListing?.folders.length ?? 0) : 0,
          )
            ? offset + pageSize
            : null;
        if (diagnosis && nextOffset === null)
          diagnosisListings.delete(diagnosisCaptureId);
        return {
          files: page,
          ...(directoryListing
            ? {
                folders: diagnosis
                  ? directoryListing.folders.slice(offset, offset + pageSize)
                  : directoryListing.folders,
              }
            : {}),
          nextOffset,
          searchLimited:
            searchLimited ||
            (diagnosis && listing.generation !== projectGeneration) ||
            verificationIncomplete ||
            directoryListing?.limited === true,
        };
      }
      case "read_source_file": {
        if (
          (!dashboard && !source.test(args.file)) ||
          excluded.test(args.file) ||
          args.file.includes("\\") ||
          args.file.startsWith("/") ||
          /^[A-Za-z]:/.test(args.file) ||
          args.file
            .split("/")
            .some((part) => !part || part === "." || part === "..") ||
          (!dashboard && /\.ipynb$/i.test(args.file))
        )
          throw Error(
            "Unsupported file; use get_notebook_cells for open notebooks",
          );
        if (fullSource && args.dashboardOffset > 0) {
          const cached = fullReads.get(
            JSON.stringify([args.file, args.dashboardVersion]),
          );
          if (cached && (await verifiedFile(cached.uri))) {
            signal?.throwIfAborted();
            return fullChunk(
              args,
              cached.content,
              cached.format,
              cached.uri,
              cached.contentVersion,
              args.dashboardVersion,
            );
          }
        }
        const observedFileGeneration = fileChangeGeneration;
        const liveNotebook =
          fullSource &&
          (vscode.workspace.notebookDocuments ?? []).find(
            (notebook) => fileName(notebook.uri) === args.file,
          );
        if (liveNotebook) {
          // 열린 노트북은 저장 파일이 아니라 현재 셀과 실행 결과를 조회한다.
          const contentVersion = notebookVersion(liveNotebook);
          const cells = liveNotebook.getCells().map((cell) => ({
            index: cell.index,
            kind: cell.kind,
            document: {
              languageId: cell.document.languageId,
              source: redactContent(cell.document.getText()),
            },
            executionSummary: cell.executionSummary ?? null,
            outputs: (cell.outputs ?? [])
              .map((output) => ({
                items: output.items.flatMap((item) => {
                  if (/^image\/(png|jpeg|gif|webp)$/.test(item.mime))
                    return [
                      {
                        mime: item.mime,
                        encoding: "base64",
                        data: Buffer.from(item.data).toString("base64"),
                      },
                    ];
                  if (
                    /^(text\/|application\/(json|x\.notebook\.stream\.(stdout|stderr)|vnd\.code\.notebook\.(stdout|stderr|error)))/.test(
                      item.mime,
                    )
                  )
                    return [
                      {
                        mime: item.mime,
                        encoding: "utf8",
                        data: redactContent(
                          Buffer.from(item.data).toString("utf8"),
                        ),
                      },
                    ];
                  return [];
                }),
              }))
              .filter((output) => output.items.length),
          }));
          const content = JSON.stringify({
            file: args.file,
            totalCells: liveNotebook.cellCount,
            cells,
          });
          if (!(await verifiedFile(liveNotebook.uri)))
            throw Error("Notebook unavailable");
          signal?.throwIfAborted();
          return fullChunk(
            args,
            content,
            "notebook",
            liveNotebook.uri,
            contentVersion,
          );
        }
        const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
        const singleRootPrefix =
          !dashboard && workspaceFolders.length === 1
            ? `${workspaceFolders[0].name}/`
            : null;
        const matchesRequestedFile = (candidatePath) =>
          Boolean(candidatePath) &&
          (candidatePath === args.file ||
            (singleRootPrefix !== null &&
              !args.file.startsWith(singleRootPrefix) &&
              candidatePath === `${singleRootPrefix}${args.file}`));
        const doc = vscode.workspace.textDocuments.find((doc) =>
          matchesRequestedFile(
            dashboard ? relativeFile(doc.uri) : fileName(doc.uri),
          ),
        );
        const buildSource = (text) => {
          signal?.throwIfAborted();
          if (text.includes("\0")) throw unreadableFileError("Binary file");
          const lines = text.split(/\r?\n/);

          if (dashboard) {
            let content = redactContent(text).replace(/\r\n/g, "\n");
            if (/\.ipynb$/i.test(args.file)) {
              // JSON 구조를 보존하면서 Notebook 문자열 및 민감 필드를 마스킹한다.
              let notebook;
              try {
                notebook = JSON.parse(text);
              } catch {
                throw unreadableFileError("Invalid saved notebook");
              }
              if (!Array.isArray(notebook?.cells))
                throw unreadableFileError("Invalid saved notebook");
              content = JSON.stringify(notebook, (key, value) =>
                /^(?:api[_ -]?key|password|passwd|secret|token|authorization|client[_-]?secret|access[_-]?key)$/i.test(
                  key,
                )
                  ? "[REDACTED]"
                  : typeof value === "string"
                    ? redactContent(value)
                    : value,
              );
            }
            if (fullSource) return fullChunk(args, content, "text", uri);
            const contentVersion = createHash("sha256")
              .update(content)
              .digest("hex");
            if (/\.ipynb$/i.test(args.file)) {
              const notebook = savedNotebookPreview(
                args.file,
                content,
                contentVersion,
                notebookErrorCells,
              );
              if (!notebook) throw Error("Notebook preview unavailable");
              return { file: args.file, notebook };
            }
            const maxSourceLength = 1024 * 1024;

            const startLine =
              content.length > maxSourceLength
                ? Math.min(args.startLine ?? 1, lines.length)
                : 1;
            const selected =
              startLine === 1
                ? content
                : content
                    .split("\n")
                    .slice(startLine - 1)
                    .join("\n");
            return {
              file: args.file,
              startLine,
              totalLines: lines.length,
              content: selected.slice(0, maxSourceLength),
              truncated: startLine > 1 || selected.length > maxSourceLength,
              contentVersion,
            };
          }
          const start = args.startLine ?? 1,
            count = args.lineCount ?? 100;
          const selected = lines.slice(start - 1, start - 1 + count).join("\n");
          return {
            file: relativeFile(uri) ?? args.file,
            language: doc?.languageId ?? null,
            dirty: doc?.isDirty ?? false,
            startLine: start,
            totalLines: lines.length,
            content: clean(selected),
            truncated:
              start > 1 ||
              selected.length > 24000 ||
              start - 1 + count < lines.length,
          };
        };
        // 경로 검증 전에 해당 버전의 마스킹된 편집기 내용을 고정한다.

        const capturedSource =
          dashboard && doc && !fullSource
            ? versionedResult(
                sourceCache,
                doc,
                JSON.stringify([args.startLine ?? 1, args.lineCount ?? 100]),
                () => buildSource(doc.getText()),
              )
            : null;
        let uri = doc?.uri;
        if (!uri) {
          for (const folder of vscode.workspace.workspaceFolders ?? []) {
            const candidates = [args.file];
            if (args.file.startsWith(folder.name + "/"))
              candidates.push(args.file.slice(folder.name.length + 1));
            for (const candidate of candidates) {
              const candidateUri = candidate
                .split("/")
                .reduce(
                  (parent, part) => vscode.Uri.joinPath(parent, part),
                  folder.uri,
                );
              if (!matchesRequestedFile(relativeFile(candidateUri))) continue;
              try {
                if (await verifiedFile(candidateUri)) {
                  uri = candidateUri;
                  break;
                }
              } catch {
                /* 다음 워크스페이스 경로를 검증한다. */
              }
            }
            if (uri) break;
          }
        }
        if (!uri || !(await verifiedFile(uri)))
          throw Error("File not found or outside allowed workspace");
        const beforeRead = !doc ? await vscode.workspace.fs.stat(uri) : null;

        if (
          dashboard &&
          beforeRead &&
          Number.isFinite(capturedBefore) &&
          (!Number.isFinite(beforeRead.mtime) ||
            !Number.isFinite(beforeRead.ctime))
        )
          throw Error("File timestamps unavailable at snapshot trigger");
        if (
          !fullSource &&
          beforeRead?.size > (dashboard ? 16 : 1) * 1024 * 1024
        )
          throw Error("File exceeds read limit");
        if (
          dashboard &&
          beforeRead &&
          Number.isFinite(capturedBefore) &&
          (beforeRead.mtime > capturedBefore ||
            beforeRead.ctime > capturedBefore)
        )
          throw Error("File changed after snapshot trigger");
        signal?.throwIfAborted();
        if (doc)
          return dashboard && !fullSource
            ? capturedSource
            : buildSource(doc.getText());
        const cacheKey = JSON.stringify([uri.toString(), args.startLine ?? 1]);
        const cacheable =
          dashboard &&
          !fullSource &&
          watcher &&
          Number.isFinite(beforeRead.mtime) &&
          Number.isFinite(beforeRead.ctime);
        const cached = cacheable ? closedSourceCache.get(cacheKey) : null;
        if (
          cached &&
          !Number.isFinite(capturedBefore) &&
          cached.mtime === beforeRead.mtime &&
          cached.ctime === beforeRead.ctime &&
          cached.size === beforeRead.size
        )
          return cached.source;
        const bytes = Buffer.from(await vscode.workspace.fs.readFile(uri));

        if (dashboard) {
          if (!(await verifiedFile(uri)))
            throw Error("File path changed during snapshot read");
          const afterRead = await vscode.workspace.fs.stat(uri);

          if (Number.isFinite(capturedBefore)) {
            const confirmedBytes = Buffer.from(
              await vscode.workspace.fs.readFile(uri),
            );
            const confirmedStat = await vscode.workspace.fs.stat(uri);
            if (
              observedFileGeneration !== fileChangeGeneration ||
              !bytes.equals(confirmedBytes) ||
              confirmedStat.mtime !== afterRead.mtime ||
              confirmedStat.ctime !== afterRead.ctime ||
              confirmedStat.size !== afterRead.size
            )
              throw Error("File changed during snapshot verification");
          }
          if (
            Number.isFinite(capturedBefore) &&
            bytes.length !== afterRead.size
          )
            throw Error("File size changed during snapshot read");
          if (
            Number.isFinite(capturedBefore) &&
            (afterRead.mtime > capturedBefore ||
              afterRead.ctime > capturedBefore)
          )
            throw Error("File changed after snapshot trigger");
          if (
            beforeRead.mtime !== afterRead.mtime ||
            beforeRead.ctime !== afterRead.ctime ||
            beforeRead.size !== afterRead.size
          )
            throw Error("File changed during snapshot read");
        }

        const decoded = bytes.toString("utf8");
        if (!Buffer.from(decoded, "utf8").equals(bytes))
          throw unreadableFileError("Non-UTF-8 file");
        const result = buildSource(decoded);
        if (cacheable) {
          const size = Buffer.byteLength(JSON.stringify(result));
          if (
            closedSourceBytes + size > 16 * 1024 * 1024 ||
            closedSourceCache.size >= 2000
          )
            clearClosedSources();
          closedSourceBytes -= closedSourceCache.get(cacheKey)?.cacheBytes ?? 0;
          closedSourceBytes += size;
          closedSourceCache.set(cacheKey, {
            mtime: beforeRead.mtime,
            ctime: beforeRead.ctime,
            size: beforeRead.size,
            cacheBytes: size,
            source: result,
          });
        }
        return result;
      }
      case "get_diagnostics":
        return diagnosticResult(args, { dashboard, detectErrors, changedUris });
      case "get_terminal_execution": {
        if (dashboard)
          return {
            records: (await captureDashboardTerminals().complete()).records,
            nextOffset: null,
            coverage:
              "Only observed shell-integrated executions; output may be truncated or still collecting.",
          };
        const offset = args.offset ?? 0;
        let records = terminalRecords();

        if (args.executionId) {
          const isUnresolved = activeRuntimeTargets().some(
            (target) =>
              (target.kind === "terminal_error" &&
                target.executionId === args.executionId) ||
              (target.kind === "task_error" &&
                target.relatedExecutionId === args.executionId),
          );
          const candidates = isUnresolved
            ? [
                ...records,
                ...[...terminalHistory.values()].flatMap(
                  (history) => history.records,
                ),
              ]
            : [];
          const failedExecution = candidates.find(
            (record) => record.executionId === args.executionId && record.ended,
          );
          records = failedExecution ? [failedExecution] : [];
        }
        const selectedRecords = args.executionId
          ? records
          : records.slice(offset, offset + 1);
        return {
          records: selectedRecords.map((originalRecord) => {
            const { ended, powerShell, ...record } = originalRecord;
            const reader = outputReads.get(originalRecord);
            const selected = analysisTerminalOutput(originalRecord);
            return {
              ...record,
              output: selected.output,
              command: record.command.slice(0, 4000),
              truncated: selected.truncated,
              outputIncomplete: Boolean(!reader?.done || reader?.failed),
            };
          }),
          nextOffset:
            !args.executionId && offset + 1 < records.length
              ? offset + 1
              : null,
          coverage:
            args.executionId && !records.length
              ? "Requested unresolved execution is no longer available in retained observations."
              : "Only observed shell-integrated executions; output may be truncated or still collecting.",
        };
      }
      case "read_directory": {
        const directory = await resolveDirectory(args.directory);
        const entries = (
          await vscode.workspace.fs.readDirectory(directory)
        ).filter(
          ([entryName, type]) =>
            (type === vscode.FileType.File ||
              type === vscode.FileType.Directory) &&
            relativeFile(vscode.Uri.joinPath(directory, entryName)),
        );
        signal?.throwIfAborted();
        const offset = args.offset ?? 0;
        return {
          entries: entries
            .slice(offset, offset + 200)
            .map(([entryName, type]) => ({
              name: entryName,
              type: type === vscode.FileType.Directory ? "directory" : "file",
            })),
          nextOffset: offset + 200 < entries.length ? offset + 200 : null,
        };
      }
      case "get_notebook_documents":
        return (vscode.workspace.notebookDocuments ?? []).flatMap(
          (notebook) => {
            const file = fileName(notebook.uri);
            return file
              ? [
                  {
                    file,
                    ...(dashboard
                      ? {}
                      : { notebookType: notebook.notebookType }),
                    cellCount: notebook.cellCount,
                  },
                ]
              : [];
          },
        );
      case "get_notebook_cells":
      case "get_notebook_execution": {
        const notebook = (vscode.workspace.notebookDocuments ?? []).find(
          (item) => fileName(item.uri) === args.file,
        );
        if (!notebook) throw Error("Open workspace notebook required");
        const offset = args.offset ?? 0,
          pageSize = dashboard ? 8 : 2;
        const buildPage = () => {
          const cells = notebook
            .getCells()
            .slice(offset, offset + pageSize)
            .map((cell) => {
              if (name === "get_notebook_cells") {
                const sourceText = redactContent(cell.document.getText());
                return {
                  index: cell.index,
                  kind: cell.kind,
                  document: {
                    languageId: cell.document.languageId,
                    source: sourceText.slice(0, 8000),
                  },
                  ...(sourceText.length > 8000
                    ? { sourceTruncated: true }
                    : {}),
                };
              }
              const executionSummary = cell.executionSummary
                ? {
                    success: cell.executionSummary.success ?? null,
                    executionOrder:
                      cell.executionSummary.executionOrder ?? null,
                    timing: cell.executionSummary.timing ?? null,
                  }
                : null;
              let remainingText = 8000,
                imageIncluded = false;
              let outputsLimited =
                cell.outputs.length > 4 ||
                cell.outputs.some((output) => output.items.length > 4);

              const errorMime = (item) =>
                item.mime === "application/vnd.code.notebook.error";
              const prioritized = (items, isError) =>
                [...items].sort(
                  (first, second) =>
                    Number(isError(second)) - Number(isError(first)),
                );
              const outputs = prioritized(cell.outputs, (output) =>
                output.items.some(errorMime),
              )
                .slice(0, 4)
                .map((output) => ({
                  items: prioritized(output.items, errorMime)
                    .slice(0, 4)
                    .flatMap((item) => {
                      if (
                        /^(text\/|application\/(json|x\.notebook\.stream\.(stdout|stderr)|vnd\.code\.notebook\.(stdout|stderr|error)))/.test(
                          item.mime,
                        )
                      ) {
                        if (remainingText <= 0) {
                          outputsLimited = true;
                          return [];
                        }
                        const outputText = redactContent(
                          Buffer.from(item.data).toString("utf8"),
                        );
                        const data = outputText.slice(0, remainingText);
                        const truncated = outputText.length > data.length;
                        outputsLimited ||= truncated;
                        remainingText -= data.length;
                        return [
                          {
                            mime: item.mime,
                            encoding: "utf8",
                            data,
                            ...(truncated ? { truncated: true } : {}),
                          },
                        ];
                      }

                      if (
                        dashboard &&
                        !imageIncluded &&
                        /^image\/(png|jpeg|gif|webp)$/.test(item.mime) &&
                        item.data.byteLength <= 65536
                      ) {
                        imageIncluded = true;
                        return [
                          {
                            mime: item.mime,
                            encoding: "base64",
                            data: Buffer.from(item.data).toString("base64"),
                          },
                        ];
                      }
                      outputsLimited = true;
                      return [];
                    }),
                }))
                .filter((output) => output.items.length);
              return {
                index: cell.index,
                failureId: notebookFailureId(cell),
                executionSummary,
                outputs,
                ...(outputsLimited ? { outputsLimited: true } : {}),
              };
            });
          return {
            file: args.file,
            cellCount: notebook.cellCount,
            ...(dashboard ? { contentVersion: notebookVersion(notebook) } : {}),
            cells,
            nextOffset:
              offset + pageSize < notebook.cellCount ? offset + pageSize : null,
          };
        };

        const eventPage = dashboard
          ? name === "get_notebook_cells"
            ? versionedResult(
                notebookCache,
                notebook,
                `${name}:${offset}:${notebookVersion(notebook)}`,
                buildPage,
              )
            : buildPage()
          : null;
        if (!(await verifiedFile(notebook.uri)))
          throw Error("Open workspace notebook required");
        signal?.throwIfAborted();
        return dashboard ? eventPage : buildPage();
      }
      case "get_terminal_status":
        return {
          terminals: (vscode.window.terminals ?? []).map((terminal) => ({
            name: clean(terminal.name),
            shellIntegration: Boolean(terminal.shellIntegration),
          })),
        };
      case "get_task_execution":
        return {
          running: (vscode.tasks.taskExecutions ?? [])
            .filter(
              (item) =>
                (item.task.scope != null &&
                  item.task.scope === vscode.TaskScope?.Workspace) ||
                (item.task.scope?.uri &&
                  vscode.workspace.getWorkspaceFolder(item.task.scope.uri)),
            )
            .map((item) => ({
              name: clean(item.task.name),
              type: clean(item.task.definition?.type),
            })),
          latestObservedFailure: taskFailed(),
          failures: [...failedTasks.values()].slice(-30),
          coverage:
            "Observed failed task name and exit code; a related terminal execution ID is provided only for a unique command/cwd/time/exit match. Association is inferred, not an API-provided task identity.",
        };
      case "get_debug_session": {
        const session = vscode.debug.activeDebugSession;
        return session?.workspaceFolder &&
          vscode.workspace.getWorkspaceFolder(session.workspaceFolder.uri)
          ? { name: clean(session.name), type: clean(session.type) }
          : null;
      }
      case "get_debug_execution":
        return {
          exceptionObserved: debugFailed(),
          failures: [...failedDebugSessions.values()].slice(-30),
          coverage:
            "Observed stopped-event exception description/text only; debugger output is unavailable.",
        };
      case "get_environment_info":
        return {
          vscodeVersion: vscode.version,
          language: vscode.env.language,
          appName: vscode.env.appName,
          remoteName: vscode.env.remoteName ?? null,
        };
      case "get_extension_info":
        return {
          items: vscode.extensions.all.slice(0, 150).map((item) => ({
            id: item.id,
            version: clean(item.packageJSON?.version),
            active: item.isActive,
          })),
          truncated: vscode.extensions.all.length > 150,
        };
      case "get_workspace_configuration": {
        const resource = args.file
          ? await resolveConfigurationFile(args.file)
          : undefined;
        signal?.throwIfAborted();
        const editor = vscode.workspace.getConfiguration("editor", resource);
        return {
          scope: resource ? "file" : "unscoped",
          file: resource ? args.file : null,
          editor: {
            tabSize: editor.get("tabSize"),
            insertSpaces: editor.get("insertSpaces"),
            wordWrap: editor.get("wordWrap"),
          },
        };
      }
    }
  }
  return {
    invoke,
    getProjectGeneration,
    async captureDashboardFolders(signal, onProgress) {
      const generation = projectGeneration;
      const cached = projectPage?.directoryListing;
      if (watcher && cached && Date.now() - projectPage.at < 30000) {
        onProgress?.(cached.folders);
        return cached;
      }
      const result = await dashboardProjectFolders(signal, onProgress);
      if (
        watcher &&
        projectPage &&
        generation === projectGeneration &&
        !result.limited
      )
        projectPage.directoryListing = result;
      return result;
    },
    dashboardOpenDocuments: () => ({
      tabs: [
        ...new Set([fileName(activeUri()), ...openFiles()].filter(Boolean)),
      ],
    }),
    captureDashboardTerminals,
    dashboardDiagnostics: (changedUris) =>
      diagnosticResult(
        {},
        { dashboard: true, detectErrors: true, changedUris },
      ),
    hasRuntimeError,
    activeRuntimeTargets,
    terminalCoverage,
    dispose() {
      disposed = true;
      for (const entry of fullReads.values()) clearTimeout(entry.timer);
      fullReads.clear();
      diagnosisListings.clear();
      for (const subscription of subscriptions) subscription.dispose();
      terminals.clear();
      terminalHistory.clear();
      unavailableTerminals.clear();
      failedDebugSessions.clear();
      failedTasks.clear();
      runningTaskObservations.clear();
      terminalTargets.clear();
      closedTerminalTargets.clear();
      unfingerprintedTerminalTargetKeys.clear();
      for (const terminal of pendingTerminalIntegrations.keys())
        cancelTerminalIntegrationWait(terminal);
      clearClosedSources();
    },
  };
}
// 전송 단위만 제한하고 파일 전체 크기는 제한하지 않는다. 모든 조각은 동일 버전이어야 한다.
function dashboardSourceChunk(args, content, format, version, contentVersion) {
  const offset = args.dashboardOffset;
  if (
    offset > content.length ||
    (offset > 0 && args.dashboardVersion !== version)
  )
    throw Error("File changed during full read");
  let end = Math.min(content.length, offset + 64000);
  let result;
  do {
    result = {
      file: args.file,
      format,
      version,
      contentVersion,
      offset,
      content: content.slice(offset, end),
      nextOffset: end < content.length ? end : null,
    };
    if (Buffer.byteLength(JSON.stringify(result)) <= 85000) return result;
    end = offset + Math.floor((end - offset) / 2);
  } while (end > offset);
  throw Error("Unable to encode file chunk");
}
module.exports = { createOfficialEvidence, fileName, relativeFile };
