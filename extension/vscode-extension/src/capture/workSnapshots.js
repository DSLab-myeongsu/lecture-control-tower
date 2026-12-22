const vscode = require("vscode");
const { randomUUID, createHash } = require("node:crypto");
const {
  createOfficialEvidence,
  fileName,
  relativeFile,
} = require("./officialEvidence");
const { collectActiveTargets } = require("./activeTargets");
const { activeUri } = require("./evidence");

const MAX_PENDING_CAPTURES = 16;
const MAX_URGENT_CAPTURES = 25;
const MAX_DASHBOARD_SOURCE_FILES = 8;
const MAX_DASHBOARD_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_PROJECT_SCAN_MS = 5000;
const URGENT_PROJECT_SCAN_MS = 1000;
const CORE_CAPTURE_MS = 5000;
const URGENT_CORE_CAPTURE_MS = 2000;
const LIVE_IDLE_MS = 2400;
const LIVE_MAX_WAIT_MS = 8000;

// Use only the already active Python extension. Never start an interpreter or send home paths.
function editorEnvironment() {
  const python = vscode.extensions?.getExtension?.("ms-python.python");
  let interpreter = python ? "선택 정보 없음" : "Python 확장 미설치";
  if (python?.isActive) {
    try {
      const path =
        python.exports?.environments?.getActiveEnvironmentPath?.(
          activeUri(),
        )?.path;
      if (path)
        interpreter = path.split(/[\\/]/).filter(Boolean).pop() || interpreter;
    } catch {
      /* Environment discovery may still be in progress. */
    }
  }
  return { version: vscode.version, interpreter };
}

function createWorkSnapshots({
  logger = () => {},
  onPending = () => {},
  onSummary = onPending,
  deliveryQueue,
  onQueueError = () => {},
  shareEnvironment = false,
  liveUpdates = false,
  aiAnalysisAllowed = false,
} = {}) {
  if (!deliveryQueue) throw new Error("Snapshot delivery queue required");
  const subscriptions = [],
    pendingCaptures = new Set(),
    captureControllers = new Set();
  const captureQueue = [];
  let runningCapture = false,
    initialized = false;
  let urgentCaptureRunning = false;
  let activeProjectScan = null;
  let projectRevision = 0;
  let disposed = false,
    pendingSummary = null,
    latestSummarySequence = 0,
    sequence = 0;
  let summaryRevision = 0;
  let lastSummaryTime = 0,
    lastCaptureTime = 0;
  let previousRuntimeTargetIds = new Set();
  let previouslyHadError = false,
    diagnosticErrorCount = 0,
    notebookError = false,
    lastPublishedStatus = null;
  let deliveryLossCount = 0;

  const recentCaptureLosses = [];
  function recordCaptureLoss(event, reason) {
    recentCaptureLosses.push({
      id: event.id,
      trigger: event.trigger,
      capturedAt: event.capturedAt,
      reason,
    });
    if (recentCaptureLosses.length > 20) recentCaptureLosses.shift();
  }
  let localDeliveryFailed = false,
    deliveryFailed = false,
    collectionFailed = false,
    droppedCaptures = 0;
  let latestErrorCaptureAt = null,
    latestCollectionSequence = 0;
  let collectionPartial = false;
  const notebookFailures = new Map();
  const diagnosticTargets = new Map();
  const targetEventTimes = new Map();
  let selectedTargetId = null,
    capturedTargetId = null,
    recoveryScheduled = false;
  const closedNotebookFailures = new Map();
  const changedFiles = new Map();
  const automaticallyCollectedFiles = new Set();
  // 실패한 Notebook은 활성 편집기에서 벗어나도 다음 수집 이벤트에서 재시도한다.
  const notebookCollectionAttempts = new Map();
  const removedPaths = new Map();
  const structureTargets = new Set();
  let structureTimer;
  // 수집기 재생성 이후의 변경 순번은 이전 수집기의 순번과 독립적이다.
  const collectorGenerationId = randomUUID();
  let fileChangeRevision = 0;
  const pendingMutationAcks = new Map();
  // 절대 경로는 전송하지 않고 동일 루트 여부만 확인할 수 있는 식별자를 사용한다.
  const workspaceRoots = () =>
    (vscode.workspace.workspaceFolders ?? []).map((folder) => {
      const probe = vscode.Uri.joinPath(folder.uri, "__lct_path_probe__");
      const relative = vscode.workspace
        .asRelativePath(probe, true)
        .replace(/\\/g, "/");
      return {
        id: createHash("sha256").update(folder.uri.toString()).digest("hex"),
        prefix: relative.slice(0, Math.max(0, relative.lastIndexOf("/"))),
      };
    });
  const rootFor = (file, roots) =>
    roots
      .filter(
        ({ prefix }) =>
          !prefix || file === prefix || file.startsWith(prefix + "/"),
      )
      .sort((first, second) => second.prefix.length - first.prefix.length)[0];
  let previousRoots = workspaceRoots();
  const sameRoot = (file, before, after) => {
    const previous = rootFor(file, before),
      current = rootFor(file, after);
    return Boolean(
      previous &&
      current &&
      previous.id === current.id &&
      previous.prefix === current.prefix,
    );
  };
  function rememberChangedFile(file) {
    if (!file) return;
    changedFiles.set(file, ++fileChangeRevision);
  }

  const notebookKey = (notebook) => notebook.uri.toString();
  const hasNotebookFailure = () =>
    notebookFailures.size > 0 || closedNotebookFailures.size > 0;
  let liveTimer;
  let firstLiveChangeAt;
  const liveFiles = new Set();
  function changed(file) {
    if (
      !liveUpdates ||
      !file ||
      !initialized ||
      disposed ||
      !vscode.workspace.isTrusted
    )
      return;
    if (file) {
      liveFiles.delete(file);
      liveFiles.add(file);
      if (liveFiles.size > MAX_DASHBOARD_SOURCE_FILES)
        liveFiles.delete(liveFiles.values().next().value);
    }
    // Wait briefly for typing to pause while still publishing during continuous editing.
    const now = Date.now();
    firstLiveChangeAt ??= now;
    const delay = Math.min(
      LIVE_IDLE_MS,
      Math.max(0, firstLiveChangeAt + LIVE_MAX_WAIT_MS - now),
    );
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => {
      liveTimer = undefined;
      firstLiveChangeAt = undefined;
      const files = [...liveFiles].reverse();
      liveFiles.clear();
      if (
        !disposed &&
        vscode.workspace.isTrusted &&
        vscode.workspace.workspaceFolders?.length
      )
        capture(
          "live_update",
          files[0] ?? fileName(activeUri()),
          null,
          null,
          [],
          null,
          files,
        );
    }, delay);
  }
  const evidence = createOfficialEvidence({
    collectAnalysisDetails: aiAnalysisAllowed,
    onWorkspaceFileChanged: rememberChangedFile,
    onWorkspaceStructureChanged: observeStructureChange,
    notebookFailureId: (cell) => notebookFailures.get(cell)?.id ?? null,
    onRuntimeStatusChange: () => {
      if (!disposed) Promise.resolve().then(publishSummary);
    },
    onTerminalError: (event) => failedExecution("terminal_error", event),
    onDebugError: (target) =>
      capture("debug_error", null, null, null, [], target),
    onTaskError: (event) => failedExecution("task_error", event),
  });
  let previousDiagnosticErrors = new Set();
  function runtimeError() {
    return notebookError || evidence.hasRuntimeError();
  }

  function activeTargets() {
    return collectActiveTargets({
      notebookFailures,
      closedNotebookFailures,
      diagnosticTargets,
      evidence,
    });
  }
  function selectTarget(preferred) {
    const targets = activeTargets();
    const activeIds = new Set(targets.map((target) => target.id));
    for (const id of targetEventTimes.keys())
      if (!activeIds.has(id)) targetEventTimes.delete(id);
    const chosen =
      targets.find((target) => target.id === preferred?.id) ??
      targets.find((target) => target.id === selectedTargetId) ??
      targets.at(-1) ??
      null;
    selectedTargetId = chosen?.id ?? null;
    return chosen;
  }

  function publishSummary(captureHandled = false) {
    if (
      disposed ||
      !vscode.workspace.isTrusted ||
      !vscode.workspace.workspaceFolders?.length
    )
      return;
    const currentRuntimeError = runtimeError();
    const runtimeTargetIds = new Set(
      evidence.activeRuntimeTargets().map((target) => target.id),
    );
    const runtimeTargetRecovered = [...previousRuntimeTargetIds].some(
      (id) => !runtimeTargetIds.has(id),
    );
    const newRuntimeTarget = [...runtimeTargetIds].some(
      (id) => !previousRuntimeTargetIds.has(id),
    );
    previousRuntimeTargetIds = runtimeTargetIds;
    const hadError = diagnosticErrorCount > 0 || currentRuntimeError;
    const recovered = previouslyHadError && !hadError;
    previouslyHadError = hadError;
    if (recovered && initialized && !captureHandled)
      Promise.resolve().then(() => {
        if (!disposed && diagnosticErrorCount === 0 && !runtimeError())
          capture("error_resolved");
      });
    const terminalCoverage = evidence.terminalCoverage();
    const monitoring = {
      collecting: pendingCaptures.size > 0,
      pendingUploads: deliveryQueue.size?.() ?? 0,
      collectionFailed,
      collectionPartial,
      droppedCaptures,
      recentCaptureLosses: [...recentCaptureLosses],
      deliveryFailed: deliveryFailed || localDeliveryFailed,
      deliveryLossCount,
      terminalCoverage,
    };
    const currentTarget = selectTarget();

    if (
      currentTarget &&
      (currentTarget.id !== capturedTargetId ||
        (runtimeTargetRecovered && !newRuntimeTarget)) &&
      initialized &&
      !captureHandled &&
      !recoveryScheduled
    ) {
      recoveryScheduled = true;
      Promise.resolve().then(() => {
        recoveryScheduled = false;
        const remaining = selectTarget();
        if (
          !disposed &&
          remaining &&
          (remaining.id !== capturedTargetId ||
            (runtimeTargetRecovered && !newRuntimeTarget))
        )
          capture(
            "error_resolved",
            remaining.file ?? null,
            null,
            null,
            [],
            remaining,
          );
      });
    }
    const errorEvidenceAt =
      hadError && (!currentTarget || currentTarget.id === capturedTargetId)
        ? latestErrorCaptureAt
        : null;
    const statusKey = JSON.stringify([
      diagnosticErrorCount,
      currentRuntimeError,
      errorEvidenceAt,
      currentTarget?.id ?? null,
      monitoring,
    ]);
    if (lastPublishedStatus === statusKey) return;
    lastPublishedStatus = statusKey;
    lastSummaryTime = Math.max(Date.now(), lastSummaryTime + 1);
    pendingSummary = {
      summaryOnly: true,
      schemaVersion: 1,
      revision: ++summaryRevision,
      capturedAt: new Date(lastSummaryTime).toISOString(),
      diagnostics: { counts: { errors: diagnosticErrorCount } },
      runtimeError: currentRuntimeError,
      errorEvidenceAt,
      analysisTargetId: currentTarget?.id ?? null,
      monitoring,
    };
    onSummary();
  }
  function updateSummary(result, summarySequence, captureHandled = false) {
    if (disposed || summarySequence < latestSummarySequence) return;
    latestSummarySequence = summarySequence;
    diagnosticErrorCount = result.counts.errors;
    publishSummary(captureHandled);
  }
  function listen(event, callback) {
    if (typeof event === "function")
      subscriptions.push(
        event((value) => {
          if (disposed) return;
          try {
            Promise.resolve(callback(value)).catch((error) =>
              logger("warn", "work_snapshot_event_failed", error),
            );
          } catch (error) {
            logger("warn", "work_snapshot_event_failed", error);
          }
        }),
      );
  }

  function drainCaptures() {
    if (!captureQueue.length) return;
    // 일반 수집이나 디스크 지연이 긴급 수집을 막지 않도록 한다.
    if (runningCapture) {
      if (urgentCaptureRunning || activeProjectScan) return;
      const urgentIndex = captureQueue.findIndex(
        (item) => item.isNewError || item.trigger === "help_requested",
      );
      if (urgentIndex < 0) return;
      const urgent = captureQueue.splice(urgentIndex, 1)[0];
      urgentCaptureRunning = true;
      void urgent.run(true).finally(() => {
        urgentCaptureRunning = false;
        drainCaptures();
      });
      return;
    }
    const next = captureQueue.shift();
    runningCapture = true;
    void next.run().finally(() => {
      runningCapture = false;
      drainCaptures();
    });
  }
  function capture(
    trigger,
    targetFile = null,
    diagnosticResult = null,
    terminalFailure = null,
    targetCells = [],
    preferredTarget = null,
    eventFiles = [],
    snapshotId,
  ) {
    if (disposed || !vscode.workspace.isTrusted) return;
    // A scope transition can publish an empty structure to invalidate old project paths.
    if (!vscode.workspace.workspaceFolders?.length && trigger !== "connected")
      return;
    const enqueueSnapshot =
      deliveryQueue.bindCapture?.() ??
      ((snapshot) => deliveryQueue.enqueue(snapshot));
    const captureSequence = ++sequence;
    const eventProjectRevision = projectRevision;
    const eventProjectGeneration = evidence.getProjectGeneration();
    const eventTime = Date.now();
    const analysisTarget = selectTarget(preferredTarget);
    if (
      analysisTarget?.file &&
      (preferredTarget || (trigger === "error_resolved" && !targetFile))
    )
      targetFile = analysisTarget.file;
    if (
      analysisTarget?.kind === "notebook_error" &&
      analysisTarget.file === targetFile
    )
      targetCells = [...new Set([analysisTarget.cellIndex, ...targetCells])];
    lastCaptureTime = Math.max(
      Date.parse(terminalFailure?.capturedAt ?? new Date().toISOString()),
      lastCaptureTime + 1,
    );
    const snapshot = {
      dashboardVersion: 1,
      ...(shareEnvironment ? { environment: editorEnvironment() } : {}),
      id: snapshotId ?? randomUUID(),
      capturedAt: new Date(lastCaptureTime).toISOString(),
      trigger,
      hasError:
        ![
          "connected",
          "file_saved",
          "live_update",
          "file_structure_changed",
          "notebook_opened",
          "help_requested",
          "error_resolved",
        ].includes(trigger) || runtimeError(),
      triggerFile: targetFile,
      activeFile: null,
      openEditorFiles: [],
      sources: [],
      notebooks: [],
      // 변경 경로만 전달하여 조교가 추가 조회한 파일도 필요한 경우에만 갱신한다.
      collectorGenerationId,
      changedFiles: [...changedFiles]
        .slice(0, 2000)
        .map(([file, revision]) => ({ file, revision })),
      diagnostics: [],
      projectFiles: [],
      projectFolders: [],
      removedPaths: [...removedPaths.keys()].slice(0, 2000),
      projectTruncated: true,
      projectRootNames: [],
      workspaceRoots: workspaceRoots(),
      pathRemovals: [...removedPaths]
        .slice(0, 2000)
        .map(([path, { removedAt }]) => ({ path, removedAt })),
      terminalExecutions: [],
      collectionStatus: "completed",
      collectionIssues: [],
    };

    const capturedRemovals = snapshot.removedPaths.map((path) => [
      path,
      removedPaths.get(path),
    ]);

    function markPartial(item, reason, file = null) {
      snapshot.collectionStatus = "partial";
      if (snapshot.collectionIssues.length < 100)
        snapshot.collectionIssues.push({ item, reason, file });
    }
    // 신규 오류 버전을 상세 스냅샷보다 먼저 전송하여 이전 근거로 분석하지 않도록 한다.

    const isNewError =
      trigger.endsWith("_error") ||
      (["connected", "notebook_opened"].includes(trigger) &&
        (snapshot.hasError || (diagnosticResult?.counts.errors ?? 0) > 0));
    if (analysisTarget) snapshot.analysisTarget = analysisTarget;
    if (
      isNewError ||
      (analysisTarget && analysisTarget.id !== capturedTargetId)
    ) {
      if (analysisTarget && !targetEventTimes.has(analysisTarget.id))
        targetEventTimes.set(analysisTarget.id, snapshot.capturedAt);
      latestErrorCaptureAt =
        targetEventTimes.get(analysisTarget?.id) ?? snapshot.capturedAt;
      capturedTargetId = analysisTarget?.id ?? null;
    } else if (!analysisTarget && !snapshot.hasError) capturedTargetId = null;

    const captureLimit =
      trigger === "help_requested"
        ? MAX_URGENT_CAPTURES
        : isNewError
          ? MAX_URGENT_CAPTURES - 1
          : MAX_PENDING_CAPTURES - 2;
    if (pendingCaptures.size >= captureLimit) {
      // 과부하 시 최초 연결·진행 작업을 보호하고 새 오류를 우선한다.

      const sameFileSave = captureQueue.findIndex(
        (item) =>
          (item.trigger === "file_saved" || item.trigger === "live_update") &&
          item.targetFile === targetFile,
      );
      const queuedSave =
        sameFileSave >= 0
          ? sameFileSave
          : captureQueue.findIndex(
              (item) =>
                item.trigger === "file_saved" || item.trigger === "live_update",
            );
      const queuedErrors = captureQueue
        .map((item, index) => (item.isNewError ? index : -1))
        .filter((index) => index >= 0);

      const replaceIndex =
        trigger === "help_requested"
          ? queuedSave !== -1
            ? queuedSave
            : queuedErrors.length > 1
              ? queuedErrors[0]
              : captureQueue.findIndex(
                  (item) => item.trigger === "help_requested",
                )
          : isNewError
            ? queuedSave !== -1
              ? queuedSave
              : (queuedErrors[0] ?? -1)
            : trigger === "file_saved" || trigger === "live_update"
              ? queuedSave
              : -1;
      if (replaceIndex !== -1) {
        const replaced = captureQueue.splice(replaceIndex, 1)[0];
        recordCaptureLoss(replaced.snapshot, "queue_replaced");
        replaced.cancel();
      } else recordCaptureLoss(snapshot, "queue_full");
      droppedCaptures++;
      logger("warn", "work_capture_queue_limit", undefined, {
        trigger,
        droppedCaptures,
      });
      if (replaceIndex === -1) {
        latestCollectionSequence = captureSequence;
        collectionFailed = true;
        publishSummary();
        return;
      }
    }
    const controller = new AbortController();
    captureControllers.add(controller);
    const coreController = new AbortController();
    const coreSignal = AbortSignal.any([
      controller.signal,
      coreController.signal,
    ]);
    const timer = setTimeout(
      () => coreController.abort(),
      isNewError || trigger === "help_requested"
        ? URGENT_CORE_CAPTURE_MS
        : CORE_CAPTURE_MS,
    );

    async function collect(
      name,
      args = {},
      fallback = null,
      signal = coreSignal,
      projectOptions = {},
    ) {
      try {
        // 파일 API가 취소를 무시할 수 있으므로 수집 기한에 대기를 종료한다.
        signal.throwIfAborted();
        let onAbort;
        try {
          return await Promise.race([
            name === "dashboard_project_folders"
              ? evidence.captureDashboardFolders(
                  signal,
                  projectOptions.onProjectProgress,
                )
              : evidence.invoke(name, args, signal, {
                  dashboard: true,
                  ...projectOptions,
                  capturedBefore: eventTime,
                  notebookErrorCells: args.file
                    ? [
                        ...activeTargets()
                          .filter((target) => target.file === args.file)
                          .map((target) => target.cellIndex),
                        ...(args.file === targetFile ? targetCells : []),
                      ]
                    : [],
                }),
            new Promise((_, reject) => {
              onAbort = () => reject(signal.reason);
              signal.addEventListener("abort", onAbort, { once: true });
            }),
          ]);
        } finally {
          if (onAbort) signal.removeEventListener("abort", onAbort);
        }
      } catch (error) {
        markPartial(name, signal.aborted ? "cancelled" : "failed", args.file);
        logger("warn", "work_tool_collection_failed", error, { tool: name });
        return fallback;
      }
    }
    const attemptedNotebookFiles = new Set();
    async function gatherCore() {
      // 파일 작업 전에 이벤트 시점의 Problems를 동기적으로 확보한다.
      diagnosticResult ??= evidence.dashboardDiagnostics();

      const selectedDiagnostic = diagnosticResult.errorKeys?.find(
        (row) => row.item.diagnosticId === analysisTarget?.diagnosticId,
      )?.item;
      if (
        selectedDiagnostic &&
        !diagnosticResult.items.some(
          (row) => row.diagnosticId === selectedDiagnostic.diagnosticId,
        )
      )
        diagnosticResult = {
          ...diagnosticResult,
          items: [
            {
              ...selectedDiagnostic,
              message: selectedDiagnostic.message.slice(0, 4000),
              ...(selectedDiagnostic.message.length > 4000
                ? { messageTruncated: true }
                : {}),
            },
            ...diagnosticResult.items.slice(0, 99),
          ],
        };

      const openedAtEvent = evidence.dashboardOpenDocuments();
      const activeFileAtEvent = relativeFile(activeUri());
      const candidateFiles = [
        ...new Set(
          [
            targetFile,
            analysisTarget?.file,
            activeFileAtEvent,
            ...eventFiles,
            // 변경 파일이 반복되는 기존 오류보다 밀려 갱신되지 않는 현상을 방지한다.
            ...snapshot.changedFiles
              .filter(({ file }) => automaticallyCollectedFiles.has(file))
              .map(({ file }) => file),
            // 반복 실패한 대상도 순환하여 다른 Notebook의 재시도를 막지 않는다.
            ...[...notebookCollectionAttempts]
              .filter(([, attempt]) => attempt.incomplete)
              .sort(([, first], [, second]) => first.sequence - second.sequence)
              .map(([file]) => file),
            ...activeTargets().map((target) => target.file),
            ...(diagnosticResult?.errorKeys ?? []).map((item) => item.file),
            ...(diagnosticResult?.items ?? [])
              .filter((item) => item.severity === "errors")
              .map((item) => item.file),
          ].filter(Boolean),
        ),
      ];
      let notebookCount = 0;
      const selectedFiles = candidateFiles
        .filter((file) => {
          if (!/\.ipynb$/i.test(file)) return true;
          return ++notebookCount <= 4;
        })
        .slice(0, MAX_DASHBOARD_SOURCE_FILES);
      // 결과가 없는 닫힌 Notebook도 실제 시도한 대상으로 기록한다.
      for (const file of selectedFiles)
        if (/\.ipynb$/i.test(file)) attemptedNotebookFiles.add(file);
      const openNotebookFiles = new Set(
        (vscode.workspace.notebookDocuments ?? []).map((notebook) =>
          fileName(notebook.uri),
        ),
      );
      const immediateFiles = selectedFiles.filter(
        (file) => !openNotebookFiles.has(file),
      );
      if (candidateFiles.length > selectedFiles.length)
        markPartial("source", "limit");
      const sourceArgs = (file) => ({
        file,
        startLine: Math.max(
          1,
          (diagnosticResult.items.find(
            (item) => item.file === file && item.severity === "errors",
          )?.line ?? 1) - 50,
        ),
        lineCount: 200,
      });
      const immediateSources = new Map(
        immediateFiles.map((file) => [
          file,
          collect("read_source_file", sourceArgs(file)),
        ]),
      );
      // 워크스페이스 스캔 전 오류 셀과 관련 노트북을 우선 고정한다.

      const openNotebooks = (vscode.workspace.notebookDocuments ?? []).filter(
        (notebook) => selectedFiles.includes(fileName(notebook.uri)),
      );
      const failedCellsFor = (notebook) => [
        ...new Set(
          [
            ...(fileName(notebook.uri) === targetFile ? targetCells : []),
            ...(analysisTarget?.kind === "notebook_error" &&
            fileName(notebook.uri) === analysisTarget.file
              ? [analysisTarget.cellIndex]
              : []),
            ...[...notebookFailures]
              .filter(([, failure]) => failure.notebook === notebook)
              .map(([cell]) => cell.index),
            ...(diagnosticResult?.items ?? [])
              .filter(
                (item) =>
                  item.file === fileName(notebook.uri) &&
                  item.severity === "errors",
              )
              .map((item) => item.cellIndex),
          ].filter(
            (index) =>
              Number.isInteger(index) &&
              index >= 0 &&
              index < notebook.cellCount,
          ),
        ),
      ];
      const priority = (notebook) =>
        Number(fileName(notebook.uri) === analysisTarget?.file) * 8 +
        Number(fileName(notebook.uri) === targetFile) * 4 +
        Number(failedCellsFor(notebook).length > 0) * 2 +
        Number(notebook === vscode.window.activeNotebookEditor?.notebook);
      const notebookPlans = openNotebooks
        .sort((first, second) => priority(second) - priority(first))
        .slice(0, 4)
        .map((notebook) => {
          const file = fileName(notebook.uri);
          const offsets = [
            ...new Set([
              ...failedCellsFor(notebook).map(
                (index) => Math.floor(index / 8) * 8,
              ),
              ...Array.from(
                { length: Math.min(8, Math.ceil(notebook.cellCount / 8)) },
                (_, page) => page * 8,
              ),
            ]),
          ].slice(0, 8);
          return {
            file,
            cellCount: notebook.cellCount,
            pages: offsets.map((offset) =>
              Promise.all([
                collect("get_notebook_cells", { file, offset }),
                collect("get_notebook_execution", { file, offset }),
              ]),
            ),
          };
        });
      if (openNotebooks.length > 4) markPartial("notebook", "limit");
      const terminalCapture =
        terminalFailure?.terminalCapture ??
        evidence.captureDashboardTerminals();

      snapshot.terminalExecutions = terminalCapture.initial;
      if (
        aiAnalysisAllowed &&
        ["terminal_error", "task_error"].includes(trigger) &&
        terminalCapture.initialErrorExecution
      )
        snapshot.terminalErrorExecution = terminalCapture.initialErrorExecution;
      snapshot.terminalCoverage = terminalCapture.coverage;
      const terminalResult = terminalCapture
        .complete(coreSignal)
        .then((result) => {
          snapshot.terminalExecutions = result.records;
          if (
            aiAnalysisAllowed &&
            ["terminal_error", "task_error"].includes(trigger) &&
            result.errorExecution
          )
            snapshot.terminalErrorExecution = result.errorExecution;
          snapshot.terminalCoverage =
            result.partial && result.coverage !== "none"
              ? "partial"
              : result.coverage;
          if (result.partial) markPartial("terminal", "incomplete");
        })
        .catch((error) => {
          markPartial("terminal", "failed");
          logger("warn", "terminal_snapshot_collection_failed", error);
        });
      const [active, opened, diagnostics, workspace] = await Promise.all([
        collect("get_active_document"),
        openedAtEvent,
        diagnosticResult ?? collect("get_diagnostics"),
        collect("get_workspace_info"),
      ]);
      snapshot.hasError ||= (diagnostics?.counts.errors ?? 0) > 0;
      snapshot.activeFile = active?.file ?? null;
      snapshot.triggerFile ??= snapshot.activeFile;
      snapshot.openEditorFiles = opened?.tabs ?? [];
      snapshot.diagnostics = (diagnostics?.items ?? [])
        .filter((item) => ["errors", "warnings"].includes(item.severity))
        .map(
          ({
            file,
            severity,
            message,
            line,
            column,
            source,
            code,
            cellIndex,
            diagnosticId,
            messageTruncated,
          }) => ({
            file,
            severity,
            message,
            line,
            column,
            source,
            code,
            cellIndex,
            diagnosticId,
            ...(messageTruncated ? { messageTruncated: true } : {}),
          }),
        );
      snapshot.projectRootNames =
        workspace?.folders?.map((folder) => folder.name) ?? [];
      if (
        diagnostics &&
        captureSequence >= latestSummarySequence &&
        !disposed &&
        !coreSignal.aborted
      )
        updateSummary(diagnostics, captureSequence);
      if (diagnostics?.truncated) markPartial("diagnostics", "limit");

      const relevantFiles = immediateFiles;
      const prioritySources = new Map();
      await Promise.all(
        relevantFiles.map(async (file) => {
          const source = await immediateSources.get(file);
          if (source) prioritySources.set(file, source);
        }),
      );
      for (const notebook of notebookPlans) {
        const cells = [];
        const pages = await Promise.all(notebook.pages);
        let collectionIncomplete = false;
        let contentVersion;
        for (const [source, execution] of pages) {
          if (!source || source.cellCount !== notebook.cellCount) {
            collectionIncomplete = true;
            continue;
          }
          if (contentVersion && source.contentVersion !== contentVersion) {
            collectionIncomplete = true;
            continue;
          }
          contentVersion ??= source.contentVersion;
          const executionMatches =
            execution &&
            execution.cellCount === notebook.cellCount &&
            execution.contentVersion === source.contentVersion;
          if (!executionMatches) collectionIncomplete = true;
          for (const cell of source.cells) {
            const observed = executionMatches
              ? execution.cells.find((item) => item.index === cell.index)
              : undefined;
            if (!observed) collectionIncomplete = true;
            cells.push({
              ...cell,
              failureId: observed?.failureId ?? null,
              executionSummary: observed?.executionSummary ?? null,
              outputs: observed?.outputs ?? [],
              ...(observed?.outputsLimited ? { outputsLimited: true } : {}),
            });
          }
        }
        if (collectionIncomplete)
          markPartial("notebook", "incomplete", notebook.file);
        else if (
          cells.length < notebook.cellCount ||
          cells.some((cell) => cell.sourceTruncated || cell.outputsLimited)
        )
          markPartial("notebook", "limit", notebook.file);
        snapshot.notebooks.push({
          file: notebook.file,
          totalCells: notebook.cellCount,
          cells: cells.sort((first, second) => first.index - second.index),
          contentVersion,
          ...(collectionIncomplete ? { collectionIncomplete: true } : {}),
        });
      }
      await terminalResult;
      return { relevantFiles, prioritySources };
    }

    const core = gatherCore().finally(() => clearTimeout(timer));
    async function gather(skipProjectScan = false) {
      const { relevantFiles, prioritySources } = await core;
      // 코드 본문은 이벤트 관련 문서만 수집하고 트리는 경로 정보로 제한한다.
      let remainingBytes = MAX_DASHBOARD_SOURCE_BYTES;
      for (const file of relevantFiles) {
        const source = prioritySources.get(file);
        if (!source) continue;
        if (source.notebook) {
          const bytes = Buffer.byteLength(
            JSON.stringify(source.notebook),
            "utf8",
          );
          if (bytes > remainingBytes) {
            markPartial("notebook", "limit", file);
            continue;
          }
          remainingBytes -= bytes;
          snapshot.notebooks.push(source.notebook);
          if (
            source.notebook.cells.length < source.notebook.totalCells ||
            source.notebook.cells.some(
              (cell) => cell.sourceTruncated || cell.outputsLimited,
            )
          )
            markPartial("notebook", "limit", file);
          continue;
        }
        const { startLine, totalLines, content, truncated, contentVersion } =
          source;
        const record = {
          file,
          startLine,
          totalLines,
          content,
          truncated,
          contentVersion,
        };
        const bytes = Buffer.byteLength(JSON.stringify(record), "utf8") + 1;
        if (bytes > remainingBytes) {
          markPartial("source", "limit", file);
          continue;
        }
        remainingBytes -= bytes;
        snapshot.sources.push(record);
        if (truncated) markPartial("source", "limit", file);
      }
      if (skipProjectScan) {
        snapshot.projectTruncated = true;
        markPartial("project", "incomplete");
        return;
      }

      snapshot.projectTruncated = false;
      snapshot.projectScanStartedAt = new Date().toISOString();
      // 비동기 파일 목록은 이벤트 시점의 원자적 스냅샷으로 취급하지 않는다.

      if (Date.parse(snapshot.projectScanStartedAt) > eventTime)
        markPartial("project", "observed_after_event");
      const scanController = new AbortController();
      activeProjectScan = scanController;
      const scanSignal = AbortSignal.any([
        controller.signal,
        scanController.signal,
      ]);

      if (
        captureQueue.length >= 4 ||
        captureQueue.some(
          (item) => item.isNewError || item.trigger === "help_requested",
        )
      )
        scanController.abort();
      const scanTimer = setTimeout(
        () => scanController.abort(),
        isNewError || trigger === "help_requested"
          ? URGENT_PROJECT_SCAN_MS
          : MAX_PROJECT_SCAN_MS,
      );
      const pathSets = new Map([
        [snapshot.projectFiles, new Set()],
        [snapshot.projectFolders, new Set()],
      ]);
      const addPaths = (target, paths) => {
        if (scanSignal.aborted) return;
        const existing = pathSets.get(target);
        for (const path of paths)
          if (!existing.has(path)) {
            target.push(path);
            existing.add(path);
          }
      };
      try {
        const folders = collect(
          "dashboard_project_folders",
          {},
          null,
          scanSignal,
          {
            onProjectProgress: (paths) =>
              addPaths(snapshot.projectFolders, paths),
          },
        );
        let offset = 0;
        do {
          const page = await collect(
            "find_workspace_files",
            { offset },
            null,
            scanSignal,
            {
              skipProjectFolders: true,
              onProjectProgress: (paths) =>
                addPaths(snapshot.projectFiles, paths),
            },
          );
          if (!page) {
            snapshot.projectTruncated = true;
            break;
          }
          addPaths(snapshot.projectFiles, page.files);
          snapshot.projectTruncated ||= page.searchLimited;
          offset = page.nextOffset;
        } while (offset !== null && !scanSignal.aborted);
        const folderResult = await folders;
        if (folderResult)
          addPaths(snapshot.projectFolders, folderResult.folders);
        if (!folderResult || folderResult.limited)
          snapshot.projectTruncated = true;
      } finally {
        clearTimeout(scanTimer);
        activeProjectScan = null;
        snapshot.projectScanCompletedAt = new Date().toISOString();
      }
      if (
        scanSignal.aborted ||
        projectRevision !== eventProjectRevision ||
        evidence.getProjectGeneration() !== eventProjectGeneration
      )
        snapshot.projectTruncated = true;

      if (
        projectRevision !== eventProjectRevision ||
        evidence.getProjectGeneration() !== eventProjectGeneration
      ) {
        snapshot.projectFiles = [];
        snapshot.projectFolders = [];
      }

      if (scanSignal.aborted || snapshot.projectTruncated)
        markPartial("project", "incomplete");
    }
    // 취소되어도 이미 수집된 근거는 저장한다.
    let finish;
    const task = new Promise((resolve) => {
      finish = resolve;
    });

    void core.catch(() => {});
    const run = (skipProjectScan = false) => {
      return gather(skipProjectScan)
        .catch((error) => {
          snapshot.projectTruncated = true;
          markPartial("capture", "failed");
          logger("warn", "work_snapshot_collection_failed", error);
        })
        .then(async () => {
          clearTimeout(timer);
          captureControllers.delete(controller);
          logger("info", "work_snapshot_captured", undefined, {
            snapshotId: snapshot.id,
            trigger,
            sourceCount: snapshot.sources.length,
            notebookCount: snapshot.notebooks.length,
            diagnosticCount: snapshot.diagnostics.length,
          });
          // 전송 우선순위가 아니라 이벤트 순서에 따라 수집 상태를 결정한다.
          if (captureSequence >= latestCollectionSequence) {
            latestCollectionSequence = captureSequence;
            collectionFailed = false;
            collectionPartial = snapshot.collectionStatus === "partial";
          }
          // 미확인 근거를 삭제하지 않고 일시적 디스크 오류를 재시도한다.
          for (let attempt = 0; ; attempt++) {
            try {
              await enqueueSnapshot(snapshot);
              const collectedFiles = new Set([
                ...snapshot.sources.map(({ file }) => file),
                ...snapshot.notebooks
                  .filter((notebook) => !notebook.collectionIncomplete)
                  .map(({ file }) => file),
              ]);
              // 읽기에 실패한 Notebook은 성공으로 확인하지 않으며 오래된 수집 결과는 재시도 상태를 바꾸지 않는다.
              for (const file of attemptedNotebookFiles) {
                const previousAttempt = notebookCollectionAttempts.get(file);
                if (
                  projectRevision === eventProjectRevision &&
                  sameRoot(file, snapshot.workspaceRoots, previousRoots) &&
                  (previousAttempt?.sequence ?? 0) < captureSequence
                )
                  notebookCollectionAttempts.set(file, {
                    sequence: captureSequence,
                    incomplete: !collectedFiles.has(file),
                  });
              }
              for (const file of collectedFiles)
                if (sameRoot(file, snapshot.workspaceRoots, previousRoots))
                  automaticallyCollectedFiles.add(file);
              const changes = snapshot.changedFiles.filter(
                ({ file }) =>
                  collectedFiles.has(file) ||
                  !automaticallyCollectedFiles.has(file),
              );
              if (capturedRemovals.length || changes.length)
                pendingMutationAcks.set(snapshot.id, {
                  removals: capturedRemovals,
                  changes,
                });
              localDeliveryFailed = false;
              break;
            } catch (error) {
              localDeliveryFailed = true;
              if (attempt >= 5 || disposed) throw error;

              if (!disposed) onPending();
              await new Promise((resolve) =>
                setTimeout(resolve, Math.min(4000, 250 * 2 ** attempt)),
              );
            }
          }
          if (!disposed) onPending();
        })
        .catch((error) => {
          droppedCaptures++;
          deliveryLossCount++;
          recordCaptureLoss(snapshot, "delivery_failed");
          onQueueError(error);
        })
        .finally(() => {
          pendingCaptures.delete(task);
          publishSummary();
          finish();
        });
    };
    const cancel = () => {
      controller.abort();
      clearTimeout(timer);
      captureControllers.delete(controller);
      pendingCaptures.delete(task);
      finish();
    };
    pendingCaptures.add(task);
    publishSummary();
    if (trigger === "file_saved" || trigger === "live_update") {
      captureQueue.push({
        trigger,
        targetFile,
        isNewError,
        run,
        cancel,
        snapshot,
      });
    } else {
      const firstSave = captureQueue.findIndex(
        (item) =>
          item.trigger === "file_saved" ||
          item.trigger === "live_update" ||
          (trigger === "help_requested" && item.trigger.endsWith("_error")),
      );
      captureQueue.splice(firstSave < 0 ? captureQueue.length : firstSave, 0, {
        trigger,
        targetFile,
        isNewError,
        run,
        cancel,
        snapshot,
      });
    }
    // 지속적 과부하 시 선택적 파일 탐색을 생략하고 오류 근거를 보존한다.
    if (isNewError || trigger === "help_requested" || captureQueue.length >= 4)
      activeProjectScan?.abort();
    drainCaptures();
    return snapshot.id;
  }

  listen(vscode.workspace.onDidChangeWorkspaceFolders, () => {
    projectRevision++;
    const currentRoots = workspaceRoots();
    for (const file of automaticallyCollectedFiles)
      if (!sameRoot(file, previousRoots, currentRoots))
        automaticallyCollectedFiles.delete(file);
    for (const paths of [
      changedFiles,
      removedPaths,
      structureTargets,
      notebookCollectionAttempts,
    ])
      for (const file of paths.keys())
        if (!sameRoot(file, previousRoots, currentRoots)) paths.delete(file);
    for (const [cell, failure] of notebookFailures)
      if (!fileName(failure.notebook.uri)) notebookFailures.delete(cell);
    for (const [key, failures] of closedNotebookFailures) {
      for (const [index, failure] of failures)
        if (!sameRoot(failure.file ?? "", previousRoots, currentRoots))
          failures.delete(index);
      if (!failures.size) closedNotebookFailures.delete(key);
    }
    notebookError = hasNotebookFailure();
    previousRoots = currentRoots;
  });

  function scheduleStructureCapture() {
    if (
      structureTimer ||
      disposed ||
      !initialized ||
      !vscode.workspace.isTrusted
    )
      return;
    // 연속 파일 작업 및 중복 감시 이벤트를 한 번의 수집으로 병합한다.
    structureTimer = setTimeout(() => {
      structureTimer = undefined;
      const files = [...structureTargets];
      if (
        capture("file_structure_changed", null, null, null, [], null, files)
      ) {
        structureTargets.clear();
      } else scheduleStructureCapture();
    }, 250);
  }

  function observeStructureChange(uri, removed) {
    const path = relativeFile(uri);
    if (!path || !initialized || !vscode.workspace.isTrusted || disposed)
      return;
    projectRevision++;
    if (removed) {
      lastCaptureTime = Math.max(Date.now(), lastCaptureTime + 1);
      removedPaths.set(path, {
        revision: ++fileChangeRevision,
        removedAt: new Date(lastCaptureTime).toISOString(),
      });
      for (const file of automaticallyCollectedFiles)
        if (file === path || file.startsWith(path + "/"))
          automaticallyCollectedFiles.delete(file);
      for (const paths of [changedFiles, notebookCollectionAttempts])
        for (const file of paths.keys())
          if (file === path || file.startsWith(path + "/")) paths.delete(file);
      for (const file of structureTargets)
        if (file === path || file.startsWith(path + "/"))
          structureTargets.delete(file);
      forgetNotebookPath(uri);
    } else {
      const file = fileName(uri);
      if (file) {
        structureTargets.add(file);
        rememberChangedFile(file);
      }
    }
    scheduleStructureCapture();
  }

  listen(vscode.workspace.onDidCreateFiles, (event) => {
    for (const uri of event.files) observeStructureChange(uri, false);
  });

  function forgetNotebookPath(uri) {
    const key = uri.toString().replace(/\/$/, "");
    const matches = (candidate) =>
      candidate === key || candidate.startsWith(`${key}/`);
    for (const candidate of closedNotebookFailures.keys()) {
      if (matches(candidate)) closedNotebookFailures.delete(candidate);
    }
    for (const [cell, failure] of notebookFailures) {
      if (matches(notebookKey(failure.notebook))) notebookFailures.delete(cell);
    }
    notebookError = hasNotebookFailure();
    publishSummary();
  }
  listen(vscode.workspace.onDidDeleteFiles, (event) => {
    for (const uri of event.files) observeStructureChange(uri, true);
  });
  listen(vscode.workspace.onDidRenameFiles, (event) => {
    for (const { oldUri, newUri } of event.files) {
      observeStructureChange(oldUri, true);
      observeStructureChange(newUri, false);
    }
    for (const notebook of vscode.workspace.notebookDocuments ?? [])
      seedNotebookFailures(notebook);
    publishSummary();
  });
  const notebookWatcher =
    vscode.workspace.createFileSystemWatcher?.("**/*.ipynb");
  if (notebookWatcher) {
    subscriptions.push(notebookWatcher);
    listen(notebookWatcher.onDidDelete, forgetNotebookPath);
  }
  listen(vscode.workspace.onDidChangeTextDocument, (event) => {
    if (
      event.document.uri.scheme === "vscode-notebook-cell" ||
      !event.contentChanges?.length
    )
      return;
    const file = relativeFile(event.document.uri);
    if (file) {
      rememberChangedFile(file);
      changed(file);
    }
  });
  listen(vscode.workspace.onDidSaveTextDocument, (document) => {
    if (document.uri.scheme === "vscode-notebook-cell") return;
    const file = relativeFile(document.uri);
    if (file) {
      rememberChangedFile(file);
      // A saved file already triggers a snapshot. Keep the timer if other edited files are pending.
      if (liveFiles.delete(file) && liveFiles.size === 0) {
        clearTimeout(liveTimer);
        liveTimer = undefined;
        firstLiveChangeAt = undefined;
      }
      logger("info", "work_save_observed", undefined, { file });
      capture("file_saved", file);
    }
  });
  function failedExecution(trigger, event) {
    if (Number.isInteger(event.exitCode) && event.exitCode !== 0)
      capture(
        trigger,
        null,
        null,
        event.terminalCapture ? event : null,
        [],
        event.target,
      );
  }

  function detectDiagnostics(event, initial = false) {
    if (!vscode.workspace.isTrusted) return;
    const diagnosticSequence = ++sequence;
    const result = evidence.dashboardDiagnostics(event?.uris);
    if (disposed || diagnosticSequence < latestSummarySequence) return;
    // 표시 한도를 넘어서는 오류도 상태 비교에 포함한다.
    const newError = result.errorKeys.find(
      (item) => !previousDiagnosticErrors.has(item.key),
    );
    const currentDiagnosticErrors = new Set(
      result.errorKeys.map((item) => item.key),
    );
    // 해결된 진단의 경로는 기존 대상에서 제거하기 전에 확보한다.
    const recoveredFiles = [
      ...new Set(
        [...previousDiagnosticErrors]
          .filter((key) => !currentDiagnosticErrors.has(key))
          .map((key) => diagnosticTargets.get(key)?.file)
          .filter(Boolean),
      ),
    ];
    if (!initial) for (const file of recoveredFiles) rememberChangedFile(file);
    previousDiagnosticErrors = currentDiagnosticErrors;
    for (const key of diagnosticTargets.keys())
      if (!currentDiagnosticErrors.has(key)) diagnosticTargets.delete(key);
    for (const { key, item } of result.errorKeys)
      if (!diagnosticTargets.has(key))
        diagnosticTargets.set(key, {
          id: randomUUID(),
          kind: "diagnostic_error",
          file: item.file,
          diagnosticId: item.diagnosticId,
          line: item.line,
          column: item.column,
          cellIndex: item.cellIndex,
          code: item.code,
          source: item.source,
        });
    // 오류 상태 변경을 명시적으로 수집할 때 요약 처리에서 중복 수집하지 않는다.
    const captureHandled =
      !initial && Boolean(newError || (initialized && recoveredFiles.length));
    updateSummary(result, diagnosticSequence, captureHandled);

    if (!initial && initialized && recoveredFiles.length && !newError) {
      capture(
        "error_resolved",
        recoveredFiles[0],
        result,
        null,
        [],
        null,
        recoveredFiles,
      );
    }
    if (newError && !initial) {
      const { item, key } = newError;
      const keyOf = (row) => row.diagnosticId;
      if (!result.items.some((row) => keyOf(row) === key))
        result.items = [
          {
            ...item,
            message: item.message.slice(0, 4000),
            ...(item.message.length > 4000 ? { messageTruncated: true } : {}),
          },
          ...result.items.slice(0, 99),
        ];
      capture(
        "diagnostic_error",
        newError.file,
        result,
        null,
        [],
        diagnosticTargets.get(key),
        recoveredFiles,
      );
    }
    return result;
  }
  listen(vscode.languages?.onDidChangeDiagnostics, detectDiagnostics);
  function seedNotebookFailures(notebook) {
    if (!fileName(notebook.uri)) return;
    for (const cell of notebook.getCells()) {
      const summary = cell.executionSummary;
      if (
        summary?.success === false ||
        cell.outputs?.some((output) =>
          output.items.some(
            (item) => item.mime === "application/vnd.code.notebook.error",
          ),
        )
      ) {
        notebookFailures.set(cell, {
          id:
            notebookFailures.get(cell)?.id ??
            closedNotebookFailures.get(notebookKey(notebook))?.get(cell.index)
              ?.id ??
            randomUUID(),
          notebook,
          executionStart: summary?.timing?.startTime,
          executionOrder: summary?.executionOrder,
          awaitingSummary: false,
        });
      }
    }
    notebookError = hasNotebookFailure();
  }
  listen(vscode.workspace.onDidOpenNotebookDocument, (notebook) => {
    if (!vscode.workspace.isTrusted) return;
    const newFailures = notebook
      .getCells()
      .filter(
        (cell) =>
          !notebookFailures.has(cell) &&
          (cell.executionSummary?.success === false ||
            cell.outputs?.some((output) =>
              output.items.some(
                (item) => item.mime === "application/vnd.code.notebook.error",
              ),
            )),
      );

    const retainedFailures = closedNotebookFailures.get(notebookKey(notebook));
    if (retainedFailures) {
      for (const cell of notebook.getCells()) {
        if (
          cell.executionSummary?.success === true &&
          !cell.outputs?.some((output) =>
            output.items.some(
              (item) => item.mime === "application/vnd.code.notebook.error",
            ),
          )
        )
          retainedFailures.delete(cell.index);
      }
      for (const index of retainedFailures.keys())
        if (index >= notebook.cellCount) retainedFailures.delete(index);
      if (!retainedFailures.size)
        closedNotebookFailures.delete(notebookKey(notebook));
    }
    seedNotebookFailures(notebook);

    if (retainedFailures) {
      for (const cell of notebook.getCells())
        if (notebookFailures.has(cell)) retainedFailures.delete(cell.index);
      if (!retainedFailures.size)
        closedNotebookFailures.delete(notebookKey(notebook));
    }

    if (initialized && fileName(notebook.uri) && newFailures.length)
      capture(
        "notebook_opened",
        fileName(notebook.uri),
        null,
        null,
        newFailures.map((cell) => cell.index),
        { id: notebookFailures.get(newFailures[0])?.id },
      );
    publishSummary();
  });
  listen(vscode.workspace.onDidChangeNotebookDocument, (event) => {
    const file = fileName(event.notebook.uri);
    if (!file || !vscode.workspace.isTrusted) return;
    if (
      event.contentChanges?.length ||
      event.cellChanges.some((cell) => cell.document)
    )
      changed(file);
    rememberChangedFile(file);
    let hasNewFailure = false;
    let recoveredCell = false;
    const failedCellIndices = [];
    const recoveredCellIndices = [];
    for (const change of event.cellChanges) {
      const cell = change.cell;
      const summary = change.executionSummary;
      const hasErrorOutput = change.outputs?.some((output) =>
        output.items.some(
          (item) => item.mime === "application/vnd.code.notebook.error",
        ),
      );
      const failed = hasErrorOutput || summary?.success === false;
      const previous = cell ? notebookFailures.get(cell) : undefined;
      const executionStart = summary?.timing?.startTime;
      const executionOrder = summary?.executionOrder;
      const outputRestart = previous?.outputCleared === true && hasErrorOutput;
      const changedExecution =
        outputRestart ||
        (executionStart != null &&
          previous?.executionStart != null &&
          executionStart !== previous.executionStart) ||
        (executionOrder != null &&
          previous?.executionOrder != null &&
          executionOrder !== previous.executionOrder);

      if (cell && summary?.success === true && !hasErrorOutput) {
        const recoveredOpenCell = notebookFailures.delete(cell);
        const closedFailures = closedNotebookFailures.get(
          notebookKey(event.notebook),
        );
        const recoveredClosedCell = closedFailures?.delete(cell.index);
        if (recoveredOpenCell || recoveredClosedCell) {
          recoveredCell = true;
          if (Number.isInteger(cell.index))
            recoveredCellIndices.push(cell.index);
        }
        if (closedFailures?.size === 0)
          closedNotebookFailures.delete(notebookKey(event.notebook));
      } else if (
        cell &&
        previous &&
        changedExecution &&
        failed &&
        (outputRestart || !previous.awaitingSummary)
      ) {
        notebookFailures.delete(cell);
      }

      if (!failed) {
        if (previous && change.outputs?.length === 0)
          previous.outputCleared = true;
        continue;
      }
      const reported = cell && notebookFailures.get(cell);
      if (!reported) {
        hasNewFailure = true;
        if (Number.isInteger(cell?.index)) failedCellIndices.push(cell.index);
      }
      if (cell)
        notebookFailures.set(cell, {
          id: reported?.id ?? randomUUID(),
          notebook: event.notebook,
          executionStart:
            executionStart ??
            reported?.executionStart ??
            cell.executionSummary?.timing?.startTime,
          executionOrder:
            executionOrder ??
            reported?.executionOrder ??
            cell.executionSummary?.executionOrder,
          awaitingSummary:
            summary?.success !== false &&
            (reported?.awaitingSummary ?? !reported),
          outputCleared: false,
        });
    }

    for (const change of event.contentChanges ?? []) {
      for (const cell of change.removedCells ?? [])
        recoveredCell = notebookFailures.delete(cell) || recoveredCell;
    }
    const nextNotebookError = hasNotebookFailure();
    if (notebookError !== nextNotebookError) {
      notebookError = nextNotebookError;
      publishSummary(hasNewFailure || (initialized && recoveredCell));
    }
    // 오류 셀의 실행 결과를 후속 실행이나 편집 전에 확보한다.
    if (hasNewFailure)
      capture(
        "notebook_error",
        file,
        null,
        null,
        [...failedCellIndices, ...recoveredCellIndices],
        {
          id: notebookFailures.get(
            event.notebook.getCells()[failedCellIndices[0]],
          )?.id,
        },
      );
    else if (initialized && recoveredCell)
      capture("error_resolved", file, null, null, recoveredCellIndices);
    publishSummary();
  });
  listen(vscode.workspace.onDidCloseNotebookDocument, (notebook) => {
    const key = notebookKey(notebook);
    const unresolved = closedNotebookFailures.get(key) ?? new Map();
    for (const [cell, failure] of notebookFailures) {
      if (failure.notebook !== notebook) continue;
      unresolved.set(cell.index, {
        id: failure.id,
        kind: "notebook_error",
        file: fileName(notebook.uri),
        cellIndex: cell.index,
      });
      notebookFailures.delete(cell);
    }
    if (unresolved.size) closedNotebookFailures.set(key, unresolved);
    notebookError = hasNotebookFailure();
    publishSummary();
  });
  listen(vscode.workspace.onDidSaveNotebookDocument, (notebook) => {
    const file = fileName(notebook.uri);
    if (file) {
      rememberChangedFile(file);
      capture("file_saved", file);
    }
  });
  async function initialize(refreshWorkspace = false) {
    if (
      disposed ||
      (initialized && !refreshWorkspace) ||
      !vscode.workspace.isTrusted ||
      (!refreshWorkspace && !vscode.workspace.workspaceFolders?.length)
    )
      return;
    initialized = true;
    for (const notebook of vscode.workspace.notebookDocuments ?? [])
      seedNotebookFailures(notebook);
    let initialDiagnostics = null;
    try {
      initialDiagnostics = detectDiagnostics(undefined, true);
    } catch (error) {
      logger("warn", "initial_diagnostics_failed", error);
    }

    const initialNotebook = vscode.window.activeNotebookEditor?.notebook;
    capture(
      "connected",
      initialNotebook ? fileName(initialNotebook.uri) : null,
      initialDiagnostics,
      null,
      [],
      selectTarget(),
    );
  }
  listen(vscode.workspace.onDidGrantWorkspaceTrust, () => initialize());
  listen(vscode.workspace.onDidChangeWorkspaceFolders, () => initialize(true));
  return {
    initialize,
    // 기존 수집 동의 및 작업 공간 신뢰 조건을 유지한다.
    canCaptureHelp: () =>
      initialized &&
      !disposed &&
      vscode.workspace.isTrusted &&
      Boolean(vscode.workspace.workspaceFolders?.length),
    captureHelpRequest: (snapshotId) =>
      initialized
        ? capture("help_requested", null, null, null, [], null, [], snapshotId)
        : undefined,
    // 조교 조회는 외부 AI 전송 없이 동일 읽기 전용 도구를 사용한다.
    async readDashboardSource(args, signal) {
      // 서버가 아직 작업 공간 변경 이벤트를 받지 못했더라도 이전 루트의 조회 권한을 재사용하지 않는다.
      const verifyWorkspace = () => {
        if (
          args.dashboardWorkspaceRoot !== undefined &&
          rootFor(args.file, workspaceRoots())?.id !==
            args.dashboardWorkspaceRoot
        )
          throw Error("Workspace changed during dashboard read");
      };
      verifyWorkspace();
      const result = await evidence.invoke(
        "read_source_file",
        args,
        signal,
        args.dashboardOffset === undefined
          ? {}
          : { dashboard: true, fullSource: true },
      );
      verifyWorkspace();
      return result;
    },
    invokeTool: (name, args, signal) => {
      if (!aiAnalysisAllowed)
        return Promise.reject(new Error("AI analysis consent required"));
      return evidence.invoke(name, args, signal);
    },
    pendingSummary: () => {
      if (initialized && vscode.workspace.isTrusted) publishSummary();
      return pendingSummary;
    },
    setDeliveryFailed(failed) {
      deliveryFailed = failed;
      publishSummary();
    },
    acknowledgeSummary(summary) {
      if (pendingSummary === summary) pendingSummary = null;
    },
    pending: (options) => deliveryQueue.pending(options),
    async reject(ids) {
      await deliveryQueue.reject(ids);
      const retryRemovals = ids.some(
        (id) => pendingMutationAcks.get(id)?.removals.length,
      );
      for (const id of ids) pendingMutationAcks.delete(id);
      if (retryRemovals && removedPaths.size) scheduleStructureCapture();
      deliveryLossCount += ids.length;
      deliveryFailed = true;
      publishSummary();
    },
    async acknowledge(ids) {
      await deliveryQueue.acknowledge(ids);
      let acknowledgedRemovals = false;
      for (const id of ids) {
        const pending = pendingMutationAcks.get(id);
        if (!pending) continue;
        for (const [path, version] of pending.removals)
          if (removedPaths.get(path) === version) {
            removedPaths.delete(path);
            acknowledgedRemovals = true;
          }
        for (const { file, revision } of pending.changes)
          if (changedFiles.get(file) === revision) changedFiles.delete(file);
        pendingMutationAcks.delete(id);
      }
      if (acknowledgedRemovals && removedPaths.size) scheduleStructureCapture();
      publishSummary();
    },
    async dispose() {
      disposed = true;
      clearTimeout(liveTimer);
      clearTimeout(structureTimer);
      for (const subscription of subscriptions) subscription.dispose();
      for (const controller of captureControllers) controller.abort();
      await Promise.allSettled([...pendingCaptures]);
      evidence.dispose();
      notebookFailures.clear();
      closedNotebookFailures.clear();
      notebookCollectionAttempts.clear();
      pendingSummary = null;
    },
  };
}
module.exports = { createWorkSnapshots };
