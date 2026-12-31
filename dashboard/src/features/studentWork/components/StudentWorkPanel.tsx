import { dashboardEvents } from "../../../shared/dashboardEvents";
import {
  dashboardReadSignal,
  LOG_EXPORT_TIMEOUT_MS,
} from "../../../shared/dashboardReadTimeout";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CSSProperties,
  PointerEvent,
  Dispatch,
  SetStateAction,
} from "react";
import {
  mergeWorkFiles,
  isRemovedPath,
  requestWorkFile,
  requestProjectFiles,
  completeWorkFiles,
} from "../utils/workFileCache";
import type {
  WorkFileCache,
  WorkFileEntry,
  WorkFileCompletion,
} from "../utils/workFileCache";
import { shareUnchanged } from "../utils/stableData";
import { mergeProjectSnapshot } from "../utils/projectSnapshot";
import {
  nextFileRefreshBatch,
  matchingFailure,
  resetExhaustedFileRefreshFailures,
  nextFileRefreshFailure,
  nextFileRefreshTime,
} from "../utils/fileRefreshRetry";
import type { FileRefreshFailures } from "../utils/fileRefreshRetry";
import { fetchFullSource, SourceReadError } from "../utils/fullSource";
import {
  Monitor,
  History,
  Clock,
  Search,
  Wrench,
  Info,
  FileCode,
  Folder,
  AlertCircle,
  AlertTriangle,
  Terminal,
  CheckCircle2,
  Check,
  ChevronDown,
  BookOpen,
  Play,
  Circle,
  X,
  Files,
} from "lucide-react";
import {
  highlightCodeLines,
  languageForFile,
} from "../utils/syntaxHighlighting";
import type { CodeToken } from "../utils/syntaxHighlighting";
import {
  diagnosticLineClass,
  type DiagnosticSeverity,
} from "../utils/diagnosticHighlight";
import { parseSavedNotebook } from "../utils/savedNotebook";
import MarkdownContent from "./MarkdownContent";
import {
  ERROR_TYPE_LABELS,
  getAnalysisPresentation,
} from "../utils/analysisPresentation";
import ErrorAnalysisPanel from "./ErrorAnalysisPanel";
import type {
  WorkSnapshot,
  NotebookSnapshot,
  NotebookOutputItem,
} from "../../../shared/types/dashboard";
import {
  cleanTerminalOutput,
  formatTerminalExecution,
  getTerminalView,
  getTerminalVersion,
  getTerminalNotice,
} from "../utils/terminalOutput";

import {
  buildFileTree,
  getExpandedFolderPaths,
  getExplorerRevealFiles,
  getRelativeFilePath,
} from "../utils/projectPaths";

import type { FileTreeNode } from "../utils/projectPaths";
import { WorkFileIcon, WorkFolderIcon } from "./WorkResourceIcon";
import { closeEditorTabs } from "../utils/editorTabs";

interface WorkPanelProps {
  seatId: string;
  connected: boolean;
  awaitingEditor?: boolean;
  awaitingWork?: boolean;
  liveTerminalCoverage?: WorkSnapshot["terminalCoverage"];
  helpSnapshotId?: string | null;
  selectedCall?: { snapshotId?: string };
}

interface FileTreeProps {
  nodes: FileTreeNode[];
  currentFile?: string;
  errorFiles: Set<string>;
  availableFiles: Set<string>;
  hideCollectionWarnings?: boolean;
  onSelect: (file: string) => void;
  expandedPaths: Set<string>;
  revealKey: string;
}

function FileTreeFolder({
  node,
  expandedPaths,
  revealKey,
  ...treeProps
}: Omit<FileTreeProps, "nodes"> & { node: FileTreeNode }) {
  const folderRef = useRef<HTMLDetailsElement>(null);
  const shouldReveal = expandedPaths.has(node.path);
  // 이벤트 갱신 시 기존 탐색기 확장 상태를 유지한다.
  useEffect(() => {
    if (folderRef.current && shouldReveal) folderRef.current.open = true;
  }, [shouldReveal, revealKey]);
  return (
    <details ref={folderRef}>
      <summary title={node.path}>
        <ChevronDown size={13} className="lct-work-chevron" />
        <WorkFolderIcon folder={node.path} />
        <span>{node.name}</span>
      </summary>
      <div className="lct-work-tree-children">
        <FileTree
          nodes={node.children}
          {...treeProps}
          expandedPaths={expandedPaths}
          revealKey={revealKey}
        />
      </div>
    </details>
  );
}

function FileTree({
  nodes,
  currentFile,
  errorFiles,
  availableFiles,
  hideCollectionWarnings,
  onSelect,
  expandedPaths,
  revealKey,
}: FileTreeProps) {
  return (
    <>
      {nodes.map((node) =>
        node.isFolder ? (
          <FileTreeFolder
            key={node.path}
            node={node}
            currentFile={currentFile}
            errorFiles={errorFiles}
            availableFiles={availableFiles}
            hideCollectionWarnings={hideCollectionWarnings}
            onSelect={onSelect}
            expandedPaths={expandedPaths}
            revealKey={revealKey}
          />
        ) : (
          <button
            type="button"
            title={`${node.path}${hideCollectionWarnings || availableFiles.has(node.path) ? "" : " (본문 미수집)"}`}
            aria-pressed={node.path === currentFile}
            className={`${node.path === currentFile ? "selected" : ""}${availableFiles.has(node.path) ? "" : " unavailable"}`}
            key={node.path}
            onClick={() => onSelect(node.path)}
          >
            <WorkFileIcon file={node.path} />
            <span>{node.name}</span>
            {errorFiles.has(node.path) && (
              <AlertCircle size={14} className="lct-work-error" />
            )}
          </button>
        ),
      )}
    </>
  );
}

interface FileSelection {
  file: string;
  line: number;
  severity: DiagnosticSeverity;
  revision: number;
  cellIndex?: number | null;
}

// 파일별 요청 수명을 분리하여 다른 파일의 완료가 진행 중인 요청을 취소하지 않도록 한다.
function ProjectFileRequest({
  pendingRequest,
  liveSeatId,
  liveSessionId,
  onComplete,
  setFailedRequests,
}: {
  pendingRequest: WorkFileEntry;
  liveSeatId: string;
  liveSessionId: string;
  onComplete: (completion: WorkFileCompletion) => void;
  setFailedRequests: Dispatch<SetStateAction<FileRefreshFailures>>;
}) {
  const {
    file: pendingFile,
    snapshotId: pendingSnapshotId,
    previewVersion: pendingPreviewVersion,
  } = pendingRequest;
  useEffect(() => {
    const controller = new AbortController();
    void fetchFullSource(
      { seatId: liveSeatId, sessionId: liveSessionId },
      pendingRequest,
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted) {
          onComplete({ request: pendingRequest, result });
          setFailedRequests((previous) => {
            if (!Object.hasOwn(previous, pendingRequest.file)) return previous;
            const next = { ...previous };
            delete next[pendingRequest.file];
            return next;
          });
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setFailedRequests((previous) => ({
            ...previous,
            [pendingRequest.file]: nextFileRefreshFailure(
              previous[pendingRequest.file],
              pendingRequest.snapshotId,
              Date.now(),
              error instanceof SourceReadError && error.permanent,
              pendingRequest.previewVersion,
            ),
          }));
      });
    return () => controller.abort();
    // 변경 없는 이벤트는 진행 중인 동일 버전의 파일 전송을 취소하지 않는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    pendingFile,
    pendingSnapshotId,
    pendingPreviewVersion,
    liveSeatId,
    liveSessionId,
    onComplete,
    setFailedRequests,
  ]);

  return null;
}

function ProjectPanel({
  snapshot,
  hideCollectionWarnings = false,
  liveScope,
  fileCache,
  setFileCache,
  selection,
  explorerWidth,
  onExplorerWidthChange,
}: {
  snapshot: WorkSnapshot;
  liveScope?: { seatId: string; sessionId: string };
  fileCache?: WorkFileCache;
  setFileCache?: Dispatch<SetStateAction<WorkFileCache>>;
  selection: FileSelection | null;
  hideCollectionWarnings?: boolean;
  explorerWidth: number;
  onExplorerWidthChange: (width: number) => void;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const dragOffset = useRef(0);
  const [resizing, setResizing] = useState(false);

  const clampWidth = (width: number) =>
    width < 7 ? 0 : Math.max(7, Math.min(85, width));
  function resizeExplorer(event: PointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const bounds = bodyRef.current?.getBoundingClientRect();
    if (bounds && bounds.width > 6)
      onExplorerWidthChange(
        clampWidth(
          ((event.clientX - bounds.left - dragOffset.current) /
            (bounds.width - 6)) *
            100,
        ),
      );
  }
  const [manualSelection, setManualSelection] = useState<{
    file: string;
    revision: number;
  }>({ file: "", revision: -1 });
  const diagnosticSelected =
    selection !== null && selection.revision > manualSelection.revision;
  const selectedFile = diagnosticSelected
    ? selection.file
    : manualSelection.file;
  const codeRef = useRef<HTMLDivElement>(null);
  const projectFilePaths = new Set(snapshot.projectFiles ?? []);
  const files = [
    ...new Set([
      ...(snapshot.projectFiles ?? []),
      ...Object.keys(fileCache ?? {}),
      ...(snapshot.openEditorFiles ?? []),
      ...[snapshot.activeFile, snapshot.triggerFile].filter(
        (file): file is string => Boolean(file),
      ),
      ...(snapshot.notebooks ?? []).map((item) => item.file),
      ...snapshot.sources.map((source) => source.file),
      ...snapshot.diagnostics.map((item) => item.file),
    ]),
  ].filter(
    (file) =>
      !isRemovedPath(file, snapshot.removedPaths) ||
      projectFilePaths.has(file) ||
      Boolean(fileCache && Object.hasOwn(fileCache, file)),
  );
  // 본문이나 터미널만 변경되면 기존 트리 참조를 유지한다.
  const treePathsKey = JSON.stringify([files, snapshot.projectFolders ?? []]);
  const treeNodes = useMemo(() => {
    const [treeFiles, treeFolders]: [string[], string[]] =
      JSON.parse(treePathsKey);
    return buildFileTree(treeFiles, treeFolders);
  }, [treePathsKey]);
  const revealFiles = getExplorerRevealFiles(snapshot, selectedFile);
  const [openFiles, setOpenFiles] = useState<string[]>(() => {
    const initialFile = revealFiles.find((file) => files.includes(file));
    return initialFile ? [initialFile] : [];
  });
  const [closedAll, setClosedAll] = useState(false);
  const scrollPositions = useRef(
    new Map<string, { top: number; left: number }>(),
  );
  const currentFile =
    closedAll && !diagnosticSelected
      ? undefined
      : selectedFile && files.includes(selectedFile)
        ? selectedFile
        : (openFiles.find((file) => files.includes(file)) ??
          revealFiles.find((file) => files.includes(file)));
  useEffect(() => {
    if (!currentFile || openFiles.includes(currentFile)) return;
    const frame = requestAnimationFrame(() =>
      setOpenFiles((previous) =>
        previous.includes(currentFile) ? previous : [...previous, currentFile],
      ),
    );
    return () => cancelAnimationFrame(frame);
  }, [currentFile, openFiles]);
  const visibleTabs = [
    ...new Set([...openFiles, ...(currentFile ? [currentFile] : [])]),
  ].filter((file) => files.includes(file));
  // 파일별 스크롤 위치를 유지하고 진단 위치 이동은 별도로 처리한다.
  useEffect(() => {
    if (!currentFile || !codeRef.current) return;
    const position = scrollPositions.current.get(currentFile);
    codeRef.current.scrollTop = position?.top ?? 0;
    codeRef.current.scrollLeft = position?.left ?? 0;
  }, [currentFile]);
  const errorFiles = useMemo(
    () =>
      new Set(
        snapshot.diagnostics
          .filter((item) => item.severity === "errors")
          .map((item) => item.file),
      ),
    [snapshot.diagnostics],
  );
  // 자동 수집 이벤트가 조교의 폴더 열기/닫기 상태를 변경하지 않도록 한다.
  const [initialRevealFiles] = useState(() => revealFiles);
  const expandedPaths = getExpandedFolderPaths([
    ...initialRevealFiles,
    selectedFile,
  ]);
  const revealKey = JSON.stringify([selectedFile, selection?.revision]);
  const displayFile = currentFile
    ? getRelativeFilePath(currentFile, snapshot.projectRootNames)
    : "소스 코드";
  const entry =
    currentFile && fileCache && Object.hasOwn(fileCache, currentFile)
      ? fileCache[currentFile]
      : undefined;
  const source =
    entry?.source ??
    (!entry
      ? snapshot.sources.find((item) => item.file === currentFile)
      : undefined);
  const notebook = useMemo(
    () =>
      entry?.notebook ??
      (!entry
        ? snapshot.notebooks?.find((item) => item.file === currentFile)
        : undefined) ??
      (source && !source.truncated
        ? parseSavedNotebook(
            source.file,
            source.content,
            entry?.full ?? !liveScope,
          )
        : undefined),
    [entry, snapshot.notebooks, currentFile, source, liveScope],
  );
  const sourceLines = useMemo(
    () =>
      highlightCodeLines(source?.content ?? "", languageForFile(currentFile)),
    [source?.content, currentFile],
  );
  const currentDiagnostics = useMemo(
    () => snapshot.diagnostics.filter((item) => item.file === currentFile),
    [snapshot.diagnostics, currentFile],
  );
  const [failedRequests, setFailedRequests] = useState<FileRefreshFailures>({});
  const [retryClock, setRetryClock] = useState(() => Date.now());
  const retryTime = nextFileRefreshTime(
    fileCache ?? {},
    failedRequests,
    retryClock,
  );
  useEffect(() => {
    if (!Number.isFinite(retryTime)) return;
    const timer = setTimeout(
      () => setRetryClock(Date.now()),
      Math.max(0, retryTime - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [retryTime, retryClock]);
  const [pendingRequests, setPendingRequests] = useState<WorkFileEntry[]>([]);
  useEffect(() => {
    const priorityFiles = [
      currentFile,
      snapshot.activeFile,
      ...errorFiles,
    ].filter((file): file is string => Boolean(file));
    const frame = requestAnimationFrame(() => {
      setPendingRequests((previous) => {
        const next = nextFileRefreshBatch(
          fileCache ?? {},
          failedRequests,
          Math.max(retryClock, Date.now()),
          priorityFiles,
          previous,
        );
        if (
          next.length === previous.length &&
          next.every(
            (item, idx) =>
              item.file === previous[idx].file &&
              item.snapshotId === previous[idx].snapshotId &&
              item.previewVersion === previous[idx].previewVersion,
          )
        ) {
          return previous;
        }
        return next;
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [
    fileCache,
    failedRequests,
    retryClock,
    currentFile,
    snapshot.activeFile,
    errorFiles,
  ]);
  const liveSeatId = liveScope?.seatId;
  const liveSessionId = liveScope?.sessionId;
  const completionQueue = useRef<WorkFileCompletion[]>([]);
  const completionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  // 짧은 시간 내 완료된 요청을 묶되 좌석 전환 시 이전 응답을 폐기한다.
  const onComplete = useCallback(
    (completion: WorkFileCompletion) => {
      completionQueue.current.push(completion);
      if (completionTimer.current !== undefined) return;
      completionTimer.current = setTimeout(() => {
        completionTimer.current = undefined;
        const completions = completionQueue.current.splice(0);
        setFileCache?.((previous) => completeWorkFiles(previous, completions));
      }, 16);
    },
    [setFileCache],
  );
  useEffect(
    () => () => {
      clearTimeout(completionTimer.current);
      completionTimer.current = undefined;
      completionQueue.current = [];
    },
    [liveSeatId, liveSessionId, setFileCache],
  );

  useEffect(() => {
    if (!liveSeatId || !liveSessionId || !setFileCache) return;
    setFileCache((previous) => requestProjectFiles(previous, snapshot));
  }, [liveSeatId, liveSessionId, setFileCache, snapshot]);

  useEffect(() => {
    if (!liveSeatId || !liveSessionId) return;
    const onConnect = () => {
      setFailedRequests(resetExhaustedFileRefreshFailures);
      setRetryClock(Date.now());
    };
    dashboardEvents.on("connect", onConnect);
    return () => {
      dashboardEvents.off("connect", onConnect);
    };
  }, [liveSeatId, liveSessionId]);

  function requestFile(file: string) {
    if (!liveScope || !setFileCache) return;
    setFailedRequests((previous) => {
      const next = { ...previous };
      delete next[file];
      return next;
    });
    setFileCache((previous) => requestWorkFile(previous, file, snapshot));
  }

  function selectFile(file: string) {
    setClosedAll(false);
    setOpenFiles((previous) => [
      ...new Set([...previous, ...(currentFile ? [currentFile] : []), file]),
    ]);
    setManualSelection({ file, revision: selection?.revision ?? 0 });
    requestFile(file);
  }
  function closeFile(file?: string) {
    const next = closeEditorTabs(
      visibleTabs,
      currentFile,
      selection?.revision ?? 0,
      file,
    );
    setOpenFiles(next.remainingTabs);
    if (next.manualSelection) {
      setClosedAll(next.remainingTabs.length === 0);
      setManualSelection(next.manualSelection);
    }
  }
  // Problems에서 선택한 파일도 프로젝트 파일 클릭과 동일한 전체 조회를 지원한다.
  useEffect(() => {
    if (!diagnosticSelected || !selection) return;
    const frame = requestAnimationFrame(() => {
      setClosedAll(false);
      setOpenFiles((previous) => [...new Set([...previous, selection.file])]);
      if (liveSeatId && liveSessionId && setFileCache) {
        setFailedRequests((previous) => {
          const next = { ...previous };
          delete next[selection.file];
          return next;
        });
        setFileCache((previous) =>
          requestWorkFile(previous, selection.file, snapshot),
        );
      }
    });
    return () => cancelAnimationFrame(frame);
    // 이벤트로 snapshot이 바뀌더라도 동일 선택을 반복 요청하지 않는다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    selection?.revision,
    diagnosticSelected,
    liveSeatId,
    liveSessionId,
    setFileCache,
  ]);
  const errorLines = new Set(
    snapshot.diagnostics
      .filter((item) => item.file === currentFile && item.severity === "errors")
      .map((item) => item.line),
  );
  const selectedLine = diagnosticSelected ? selection.line : null;
  const selectedSeverity = diagnosticSelected ? selection.severity : null;
  useEffect(() => {
    if (selectedLine === null) return;
    const container = codeRef.current;
    const line = container?.querySelector<HTMLElement>(
      diagnosticSelected && selection.cellIndex != null
        ? `[data-cell="${selection.cellIndex}"] [data-line="${selectedLine}"]`
        : `[data-line="${selectedLine}"]`,
    );
    if (container && line)
      container.scrollTop +=
        line.getBoundingClientRect().top -
        container.getBoundingClientRect().top -
        36;
  }, [
    selectedLine,
    selection?.revision,
    selection?.cellIndex,
    diagnosticSelected,
    currentFile,
    // 동일 파일의 데이터 갱신은 사용자의 스크롤을 강제로 이동하지 않는다.
  ]);
  return (
    <section className="lct-work-card">
      {liveSeatId &&
        liveSessionId &&
        setFileCache &&
        pendingRequests.map((request) => (
          <ProjectFileRequest
            key={JSON.stringify([
              liveSeatId,
              liveSessionId,
              request.file,
              request.snapshotId,
              request.previewVersion,
            ])}
            pendingRequest={request}
            liveSeatId={liveSeatId}
            liveSessionId={liveSessionId}
            onComplete={onComplete}
            setFailedRequests={setFailedRequests}
          />
        ))}
      <div className="lct-work-card-heading">
        <h4>
          <Folder size={17} /> 프로젝트 구조
        </h4>
      </div>
      <div
        ref={bodyRef}
        className={`lct-work-body${resizing ? " is-resizing" : ""}`}
        style={{ "--lct-explorer-width": `${explorerWidth}%` } as CSSProperties}
      >
        <nav
          className="lct-work-explorer"
          hidden={explorerWidth === 0}
          tabIndex={0}
          aria-label="프로젝트 구조"
        >
          {treeNodes.length ? (
            <FileTree
              nodes={treeNodes}
              currentFile={currentFile}
              errorFiles={errorFiles}
              expandedPaths={expandedPaths}
              revealKey={revealKey}
              availableFiles={
                new Set([
                  ...snapshot.sources.map((item) => item.file),
                  ...Object.values(fileCache ?? {})
                    .filter((item) => item.source || item.notebook)
                    .map((item) => item.file),
                  ...(snapshot.notebooks ?? []).map((item) => item.file),
                ])
              }
              hideCollectionWarnings={hideCollectionWarnings}
              onSelect={selectFile}
            />
          ) : (
            <p className="lct-work-empty">수집된 파일 없음</p>
          )}
          {snapshot.projectTruncated && !hideCollectionWarnings && (
            <p className="lct-work-note">일부 파일 목록만 수집됨</p>
          )}
        </nav>
        <div
          className="lct-work-splitter"
          role="separator"
          aria-label="프로젝트 구조 너비 조절"
          aria-orientation="vertical"
          aria-valuemin={0}
          aria-valuemax={85}
          aria-valuenow={Math.round(explorerWidth)}
          tabIndex={0}
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary) return;
            event.preventDefault();
            dragOffset.current =
              event.clientX - event.currentTarget.getBoundingClientRect().left;
            event.currentTarget.setPointerCapture(event.pointerId);
            setResizing(true);
          }}
          onPointerMove={resizeExplorer}
          onPointerUp={(event) => {
            resizeExplorer(event);
            if (event.currentTarget.hasPointerCapture(event.pointerId))
              event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onLostPointerCapture={() => setResizing(false)}
          onPointerCancel={() => setResizing(false)}
          onKeyDown={(event) => {
            const nextWidth =
              event.key === "ArrowLeft"
                ? explorerWidth - 2
                : event.key === "ArrowRight"
                  ? explorerWidth === 0
                    ? 10
                    : explorerWidth + 2
                  : event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? 85
                      : null;
            if (nextWidth !== null) {
              event.preventDefault();
              onExplorerWidthChange(clampWidth(nextWidth));
            }
          }}
        />
        <div className="lct-work-editor">
          <div className="lct-editor-tabbar">
            <div
              className="lct-editor-tabs"
              role="group"
              aria-label="열린 파일"
            >
              {visibleTabs.map((file) => (
                <div
                  className="lct-editor-tab"
                  key={file}
                  data-active={file === currentFile}
                >
                  <button
                    type="button"
                    aria-pressed={file === currentFile}
                    title={file}
                    onClick={() => selectFile(file)}
                  >
                    <WorkFileIcon file={file} />
                    {file.split("/").pop()}
                  </button>
                  <button
                    type="button"
                    aria-label={`${file} 탭 닫기`}
                    onClick={() => closeFile(file)}
                  >
                    <X size={14} />
                  </button>
                </div>
              ))}
            </div>
            {visibleTabs.length > 0 && (
              <button
                type="button"
                className="lct-editor-close-all"
                title="모든 파일 닫기"
                aria-label="모든 파일 닫기"
                onClick={() => closeFile()}
              >
                <Files size={15} aria-hidden="true" />
                <X size={10} aria-hidden="true" />
              </button>
            )}
          </div>
          <div className="lct-work-file-heading">
            {currentFile ? (
              <WorkFileIcon file={currentFile} size={16} />
            ) : (
              <FileCode size={16} />
            )}
            <span title={displayFile}>{displayFile}</span>
            {entry?.stale && !entry.refresh && <span>자동 수집 갱신 대기</span>}
            {entry?.refresh && (
              <span>
                {matchingFailure(entry, failedRequests)
                  ? "파일 조회 실패"
                  : "파일 조회 중"}
              </span>
            )}
          </div>
          <div
            className={`lct-work-code${notebook ? " lct-work-code-notebook" : ""}`}
            ref={codeRef}
            onScroll={(event) => {
              if (currentFile)
                scrollPositions.current.set(currentFile, {
                  top: event.currentTarget.scrollTop,
                  left: event.currentTarget.scrollLeft,
                });
            }}
            tabIndex={0}
            aria-label="소스 코드"
          >
            {notebook ? (
              <NotebookView
                diagnostics={currentDiagnostics}
                notebook={notebook}
                selectedCellIndex={
                  diagnosticSelected ? selection.cellIndex : null
                }
                selectedLine={selectedLine}
                selectedSeverity={selectedSeverity}
              />
            ) : source && source.content === "" ? (
              <p className="lct-work-empty">파일 내용 없음</p>
            ) : source ? (
              sourceLines.map((line, index) => {
                const lineNumber = (source.startLine ?? 1) + index;
                return (
                  <div
                    key={lineNumber}
                    data-line={lineNumber}
                    className={diagnosticLineClass(
                      errorLines.has(lineNumber),
                      selectedLine === lineNumber ? selectedSeverity : null,
                    )}
                  >
                    <span>{lineNumber}</span>
                    <code>
                      <HighlightedCodeLine tokens={line} />
                    </code>
                  </div>
                );
              })
            ) : (
              <p className="lct-work-empty">
                {entry?.refresh
                  ? matchingFailure(entry, failedRequests)
                    ? "파일을 조회할 수 없습니다."
                    : "파일 조회 중"
                  : currentFile
                    ? hideCollectionWarnings
                      ? "파일을 조회할 수 없습니다."
                      : "수집 대상이 아니거나 조회할 수 없는 파일"
                    : "프로젝트 구조에서 파일을 선택하세요."}
              </p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

function NotebookOutput({ item }: { item: NotebookOutputItem }) {
  // 노트북에서 반환된 HTML·JavaScript·SVG는 실행하지 않는다.
  const normalizedBase64 =
    item.encoding === "base64" ? item.data.replace(/\s+/g, "") : "";
  if (
    normalizedBase64 &&
    /^image\/(png|jpeg|gif|webp)$/.test(item.mime) &&
    /^[A-Za-z0-9+/=]+$/.test(normalizedBase64)
  )
    return (
      <img
        className="lct-notebook-image"
        src={`data:${item.mime};base64,${normalizedBase64}`}
        alt="셀 실행 결과"
      />
    );
  let content = item.data;
  if (item.mime === "application/vnd.code.notebook.error") {
    try {
      const error = JSON.parse(content);
      content =
        error.stack ??
        error.traceback?.join("\n") ??
        `${error.name ?? "Error"}: ${error.message ?? ""}`;
    } catch {
      /* 원본 오류 텍스트를 그대로 표시한다. */
    }
  }
  return (
    <pre className={item.mime.includes("error") ? "lct-work-error" : ""}>
      {cleanTerminalOutput(String(content))}
    </pre>
  );
}
const HighlightedCodeLine = memo(function HighlightedCodeLine({
  tokens,
}: {
  tokens: CodeToken[];
}) {
  return (
    <>
      {tokens.length
        ? tokens.map((token, index) =>
            token.className ? (
              <span key={index} className={token.className}>
                {token.text}
              </span>
            ) : (
              token.text
            ),
          )
        : " "}
    </>
  );
});

const NotebookView = memo(function NotebookView({
  notebook,
  selectedCellIndex,
  selectedLine,
  selectedSeverity,
  diagnostics,
}: {
  diagnostics: WorkSnapshot["diagnostics"];
  notebook: NotebookSnapshot;
  selectedCellIndex?: number | null;
  selectedLine?: number | null;
  selectedSeverity?: DiagnosticSeverity | null;
}) {
  return (
    <div className="lct-notebook">
      <div className="lct-notebook-cells">
        {notebook.cells.length === 0 && (
          <p className="lct-notebook-empty">수집된 셀 없음</p>
        )}
        {notebook.cells.map((cell) => {
          const isMarkdown = cell.kind === 1;
          const isSelected = selectedCellIndex === cell.index;
          const execution = cell.executionSummary;
          const hasUnfinishedTiming =
            execution?.timing?.startTime != null &&
            execution.timing.endTime == null;
          const hasErrorOutput = cell.outputs.some((output) =>
            output.items.some(
              (item) => item.mime === "application/vnd.code.notebook.error",
            ),
          );
          const status =
            execution?.success === false || hasErrorOutput
              ? "failed"
              : execution?.success === true
                ? "success"
                : "unknown";
          const StatusIcon =
            status === "failed"
              ? AlertCircle
              : status === "success"
                ? CheckCircle2
                : Circle;
          const statusLabel =
            status === "failed"
              ? "실행 실패"
              : status === "success"
                ? "실행 완료"
                : hasUnfinishedTiming
                  ? "실행 종료 기록 미확인"
                  : "실행 상태 미확인";
          const source = String(cell.document.source ?? "");
          const sourceLines = highlightCodeLines(
            source,
            cell.document.languageId ?? "",
          );
          return (
            <section
              className={`lct-notebook-cell${isSelected ? " is-selected" : ""}${isMarkdown ? " is-markdown" : ""}`}
              key={cell.index}
              data-cell={cell.index}
            >
              <div className="lct-notebook-gutter" aria-hidden="true">
                {isMarkdown ? (
                  <BookOpen size={15} />
                ) : (
                  <>
                    <Play size={15} />
                    <span>[{execution?.executionOrder ?? " "}]</span>
                  </>
                )}
              </div>
              <div className="lct-notebook-cell-body">
                {/* Markdown 셀은 선택 여부와 관계없이 렌더링된 내용만 표시한다. */}
                {isMarkdown ? (
                  <div className="lct-notebook-markdown">
                    <MarkdownContent text={source} />
                  </div>
                ) : (
                  <div className="lct-notebook-input">
                    <div className="lct-notebook-source">
                      {sourceLines.map((line, index) => (
                        <div
                          className={diagnosticLineClass(
                            diagnostics.some(
                              (item) =>
                                item.severity === "errors" &&
                                item.cellIndex === cell.index &&
                                item.line === index + 1,
                            ),
                            isSelected && selectedLine === index + 1
                              ? selectedSeverity
                              : null,
                          )}
                          data-line={index + 1}
                          key={index}
                        >
                          <span>{index + 1}</span>
                          <code>
                            <HighlightedCodeLine tokens={line} />
                          </code>
                        </div>
                      ))}
                    </div>
                    <div className="lct-notebook-cell-footer">
                      <span className={`lct-notebook-status ${status}`}>
                        <StatusIcon size={13} />
                        {statusLabel}
                      </span>
                      <span>{cell.document.languageId || "코드"}</span>
                    </div>
                  </div>
                )}
                {cell.outputs.length > 0 && (
                  <div
                    className="lct-notebook-outputs"
                    aria-label="셀 실행 결과"
                  >
                    {cell.outputs.map((output, index) => (
                      <div className="lct-notebook-output" key={index}>
                        {output.items.map((item, itemIndex) => (
                          <NotebookOutput item={item} key={itemIndex} />
                        ))}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
});

function ProblemGroup({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.open = true;
  }, []);
  return <details ref={ref}>{children}</details>;
}

const ProblemsPanel = memo(function ProblemsPanel({
  diagnostics,
  projectRootNames,
  onSelect,
}: {
  diagnostics: WorkSnapshot["diagnostics"];
  projectRootNames?: string[];
  onSelect: (diagnostic: WorkSnapshot["diagnostics"][number]) => void;
}) {
  const errorCount = diagnostics.filter(
    (item) => item.severity === "errors",
  ).length;
  const warningCount = diagnostics.filter(
    (item) => item.severity === "warnings",
  ).length;

  return (
    <section className="lct-work-card">
      <div className="lct-work-card-heading">
        <h4>
          <AlertCircle size={17} /> Problems
        </h4>
        <div className="lct-work-counts">
          <span className="lct-work-error">오류 {errorCount}</span>
          <span className="lct-work-warning">경고 {warningCount}</span>
        </div>
      </div>
      <div
        className="lct-work-problems"
        tabIndex={0}
        role="region"
        aria-label="진단 정보"
      >
        {diagnostics.length ? (
          [...new Set(diagnostics.map((item) => item.file))].map((file) => (
            <ProblemGroup key={file}>
              <summary className="lct-vscode-problem-file">
                <ChevronDown size={14} />
                <WorkFileIcon file={file} />
                {getRelativeFilePath(file, projectRootNames)}{" "}
                <span>
                  {diagnostics.filter((item) => item.file === file).length}
                </span>
              </summary>
              {diagnostics
                .filter((item) => item.file === file)
                .map((item, index) => (
                  <div
                    className="lct-work-problem-row"
                    key={
                      item.diagnosticId ??
                      `${item.file}:${item.cellIndex}:${item.line}:${item.column}:${index}`
                    }
                    role="button"
                    tabIndex={0}
                    onClick={(event) => {
                      // 이 항목의 텍스트를 드래그하여 복사하는 동작은 위치 이동과 구분한다.
                      const textSelection = window.getSelection();
                      if (
                        textSelection &&
                        !textSelection.isCollapsed &&
                        textSelection.containsNode(event.currentTarget, true)
                      )
                        return;
                      onSelect(item);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onSelect(item);
                      }
                    }}
                  >
                    {item.severity === "errors" ? (
                      <AlertCircle size={16} className="lct-work-error" />
                    ) : (
                      <AlertTriangle size={16} className="lct-work-warning" />
                    )}
                    <div className="lct-work-problem-text">
                      <span>
                        {item.message}{" "}
                        <span className="lct-vscode-problem-meta">
                          {item.source}
                          {item.code ? `(${item.code})` : ""}
                          {item.line != null
                            ? ` [Ln ${item.line}${item.column != null ? `, Col ${item.column}` : ""}]`
                            : ""}
                        </span>
                      </span>
                    </div>
                  </div>
                ))}
            </ProblemGroup>
          ))
        ) : (
          <p className="lct-work-empty">
            <CheckCircle2 size={18} /> 진단 없음
          </p>
        )}
      </div>
    </section>
  );
});

const TerminalPanel = memo(function TerminalPanel({
  records,
  terminalCount,
  coverage,
}: {
  coverage: WorkSnapshot["terminalCoverage"];
  records: WorkSnapshot["terminalExecutions"];
  terminalCount: number;
}) {
  const executions = (records ?? []).map((record) => ({
    ...record,
    ...(record.transcript
      ? { commandLine: "", output: cleanTerminalOutput(record.output) }
      : formatTerminalExecution(record)),
  }));
  return (
    <section className="lct-work-card lct-work-terminal">
      <div className="lct-work-card-heading">
        <h4>
          <Terminal size={17} /> Terminal
        </h4>
        <span>
          터미널 {terminalCount}개
          {coverage === "partial" ? " · 일부 수집 제한" : ""}
        </span>
      </div>
      <div className="lct-work-output" tabIndex={0} aria-label="터미널 출력">
        {executions.length ? (
          executions.map(({ executionId, commandLine, output }) => (
            <div className="lct-work-execution" key={executionId}>
              {commandLine && (
                <pre className="lct-work-command">{commandLine}</pre>
              )}
              {output.trim() ? (
                <pre>{output}</pre>
              ) : (
                <p className="lct-work-empty">출력 없음</p>
              )}
            </div>
          ))
        ) : (
          <p className="lct-work-empty">출력 없음</p>
        )}
      </div>
    </section>
  );
});

export default function StudentWorkPanel({
  seatId,
  connected,
  awaitingEditor,
  awaitingWork,
  liveTerminalCoverage,
}: WorkPanelProps) {
  const [explorerWidth, setExplorerWidth] = useState(27);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [liveDetail, setLiveDetail] = useState<{
    seatId: string;
    sessionId: string;
    workspaceRevision?: number;
    snapshot: WorkSnapshot;
  } | null>(null);
  const [fileCache, setFileCache] = useState<WorkFileCache>({});
  // 조회 화면이 유지되는 동안 일시적인 통신 중단으로 누적 파일을 잃지 않는다.
  const observedSession = useRef<string | null>(null);
  const observedWorkspaceRevision = useRef<number | undefined>(undefined);
  const observedSyncCursor = useRef<number | null>(null);
  const refreshWorkRef = useRef<(() => void) | null>(null);
  const editorStateRef = useRef({ seatId, awaitingEditor, awaitingWork });

  const [aiAccess, setAiAccess] = useState({
    loaded: false,
    configured: false,
    allowed: false,
    errorEvidencePending: false,
    diagnosableSnapshotId: null as string | null,
    resultSnapshotIds: [] as string[],
    resultVersions: {} as Record<string, string>,
  });
  const [status, setStatus] = useState(
    "수강생이 아직 VS Code를 연동하지 않았습니다.",
  );
  useEffect(() => {
    if (!connected) return;
    let disposed = false;
    let accessDenied = false;
    let refreshing = false;
    let refreshAgain = false;
    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let snapshotEtag: string | null = null;
    let hasSnapshots = false;

    async function refresh() {
      if (disposed || accessDenied) return;
      if (refreshing) {
        refreshAgain = true;
        return;
      }
      refreshing = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      try {
        const query = new URLSearchParams({ seatId, view: "list" });
        const response = await fetch(`/api/dashboard/work-snapshots?${query}`, {
          cache: "no-store",
          signal: dashboardReadSignal(controller.signal, 90000),
          headers: snapshotEtag ? { "If-None-Match": snapshotEtag } : {},
        });
        if (disposed) return;
        if (response.status === 304) {
          failures = 0;
          setStatus(
            hasSnapshots ? "" : "수강생이 아직 VS Code를 연동하지 않았습니다.",
          );
          return;
        }
        if ([401, 403].includes(response.status)) {
          // 권한 거부 상태에서는 이벤트·주기 조회를 중단하고 재연결 시 다시 확인한다.
          accessDenied = true;
          refreshAgain = false;
          snapshotEtag = null;
          hasSnapshots = false;
          setSessionId(null);
          setLiveDetail(null);
          setFileCache({});
          observedSyncCursor.current = null;
          observedSession.current = null;
          observedWorkspaceRevision.current = undefined;
          setStatus(
            response.status === 401
              ? "대시보드 인증을 다시 진행해 주세요."
              : "실습 상태 조회 권한이 없습니다.",
          );
          return;
        }
        if (!response.ok)
          throw new Error(`작업 스냅샷 조회 실패 (HTTP ${response.status})`);
        const data: {
          items: Pick<WorkSnapshot, "id" | "capturedAt" | "trigger">[];
          sessionId: string | null;
          syncCursor: number;
          syncOffset?: number;
          syncStartCursor?: number;
          liveWorkspace?: { revision: number; snapshotId: string | null };
          aiConfigured?: boolean;
          aiAllowed?: boolean;
          errorEvidencePending?: boolean;
          aiDiagnosableSnapshotId?: string | null;
          aiResultSnapshotIds?: string[];
          aiResultVersions?: Record<string, string>;
        } = await response.json();
        if (disposed) return;
        snapshotEtag = response.headers.get("ETag");
        const firstLiveItem = data.liveWorkspace
          ? data.liveWorkspace.snapshotId
            ? { id: data.liveWorkspace.snapshotId }
            : undefined
          : data.items[0];
        hasSnapshots = Boolean(firstLiveItem);
        if (
          observedSession.current !== data.sessionId ||
          observedWorkspaceRevision.current !== data.liveWorkspace?.revision ||
          // 서버의 보관 범위를 벗어난 커서는 현재 범위에서 다시 초기화한다.
          (observedSyncCursor.current !== null &&
            observedSyncCursor.current < (data.syncOffset ?? 0)) ||
          !firstLiveItem
        ) {
          observedSession.current = data.sessionId;
          observedWorkspaceRevision.current = data.liveWorkspace?.revision;
          observedSyncCursor.current = null;
          setLiveDetail(null);
          setFileCache({});
        }
        setSessionId(data.sessionId);

        // 최초 조회 이후의 수신 순번을 사용하여 최근 이력 20건을 넘어선 이벤트도 누락 없이 병합한다.
        const initializing = observedSyncCursor.current === null;
        let initialSnapshot: WorkSnapshot | undefined;
        let initialFiles: WorkFileCache = {};
        const startCursor =
          initializing &&
          Number.isSafeInteger(data.syncStartCursor) &&
          (data.syncStartCursor ?? 0) > 0 &&
          (data.syncStartCursor ?? 0) < data.syncCursor
            ? data.syncStartCursor!
            : 0;
        let cursor = initializing
          ? startCursor
          : (observedSyncCursor.current ?? 0);
        async function fetchDetailSnapshot(
          snapshotId: string,
        ): Promise<WorkSnapshot | null> {
          const detailQuery = new URLSearchParams({
            seatId,
            view: "sync-detail",
            sessionId: data.sessionId!,
            snapshotId,
          });
          for (let attempt = 0; ; attempt++) {
            const detailResponse = await fetch(
              `/api/dashboard/work-snapshots?${detailQuery}`,
              {
                cache: "no-store",
                signal: dashboardReadSignal(controller.signal, 90000),
              },
            );
            if (detailResponse.ok) return detailResponse.json();
            if (
              attempt < 2 &&
              (detailResponse.status === 429 || detailResponse.status >= 500)
            ) {
              const retryAfterHeader =
                detailResponse.headers.get("Retry-After");
              const retryAfterSeconds =
                retryAfterHeader !== null ? Number(retryAfterHeader) : NaN;
              const retryDelayMs =
                detailResponse.status === 429 &&
                Number.isFinite(retryAfterSeconds) &&
                retryAfterSeconds > 0
                  ? Math.min(retryAfterSeconds * 1000, 10000)
                  : 300 * (attempt + 1);
              await new Promise<void>((resolve) => {
                if (controller.signal.aborted) {
                  resolve();
                  return;
                }
                const onAbort = () => {
                  clearTimeout(timer);
                  resolve();
                };
                const timer = setTimeout(() => {
                  controller.signal.removeEventListener("abort", onAbort);
                  resolve();
                }, retryDelayMs);
                controller.signal.addEventListener("abort", onAbort, {
                  once: true,
                });
              });
              if (disposed) return null;
              continue;
            }
            throw Error(`작업 상세 조회 실패 (HTTP ${detailResponse.status})`);
          }
        }
        function applyDetailSnapshot(snapshot: WorkSnapshot) {
          if (initializing) {
            initialFiles = mergeWorkFiles(initialFiles, snapshot);
            initialSnapshot = mergeProjectSnapshot(initialSnapshot, snapshot);
            return;
          }
          setFileCache((previous) => mergeWorkFiles(previous, snapshot));
          setLiveDetail((previous) => ({
            seatId,
            sessionId: data.sessionId!,
            workspaceRevision: data.liveWorkspace?.revision,
            snapshot: mergeProjectSnapshot(
              previous?.sessionId === data.sessionId
                ? previous.snapshot
                : undefined,
              snapshot,
            ),
          }));
        }
        async function mergeDetail(item: Pick<WorkSnapshot, "id">) {
          const snapshot = await fetchDetailSnapshot(item.id);
          if (disposed || !snapshot) return;
          applyDetailSnapshot(snapshot);
        }
        if (data.sessionId && firstLiveItem) {
          // 최초 조회는 부분 스냅샷 이전의 경로와 삭제 이벤트까지 복구한다.
          if (initializing && data.syncCursor === 0)
            await mergeDetail(firstLiveItem);
          while (cursor < data.syncCursor) {
            const after = cursor;
            const syncQuery = new URLSearchParams({
              seatId,
              sessionId: data.sessionId,
              view: "sync",
              after: String(after),
            });
            const syncResponse = await fetch(
              `/api/dashboard/work-snapshots?${syncQuery}`,
              {
                cache: "no-store",
                signal: dashboardReadSignal(controller.signal, 90000),
              },
            );
            if (syncResponse.status === 409) {
              observedSyncCursor.current = null;
              snapshotEtag = null;
            }
            if (!syncResponse.ok)
              throw Error(
                `작업 변경 이력 조회 실패 (HTTP ${syncResponse.status})`,
              );
            const page: {
              items: (Pick<WorkSnapshot, "id"> & { live?: boolean })[];
              nextCursor: number;
            } = await syncResponse.json();
            if (disposed) return;
            if (
              !page.items.length ||
              page.nextCursor !== after + page.items.length
            )
              throw Error("작업 변경 이력 순번 불일치");
            if (initializing) {
              // 서버의 좌석당 동시 상세 조회 상한(2건)에 맞춰 병렬 처리한다.
              for (let index = 0; index < page.items.length; index += 2) {
                const batch = page.items.slice(index, index + 2);
                const snapshots = await Promise.all(
                  batch.map((item) =>
                    item.live !== false
                      ? fetchDetailSnapshot(item.id)
                      : Promise.resolve(null),
                  ),
                );
                if (disposed) return;
                for (const snapshot of snapshots) {
                  if (snapshot) applyDetailSnapshot(snapshot);
                  cursor++;
                }
              }
            } else {
              for (const item of page.items) {
                if (item.live !== false) await mergeDetail(item);
                if (disposed) return;
                cursor++;
                observedSyncCursor.current = cursor;
              }
            }
          }
          if (disposed) return;
          // 복구 중 과거 화면을 표시하거나 과거 파일을 자동 요청하지 않는다.
          if (initializing) {
            if (!initialSnapshot)
              throw Error("현재 작업 자료를 복구하지 못했습니다.");
            setFileCache(initialFiles);
            setLiveDetail({
              seatId,
              sessionId: data.sessionId,
              workspaceRevision: data.liveWorkspace?.revision,
              snapshot: initialSnapshot,
            });
            observedSyncCursor.current = cursor;
          }
        }

        failures = 0;
        setAiAccess((previous) =>
          shareUnchanged(previous, {
            loaded: true,
            configured: data.aiConfigured === true,
            allowed: data.aiAllowed === true,
            errorEvidencePending: data.errorEvidencePending === true,
            diagnosableSnapshotId: data.aiDiagnosableSnapshotId ?? null,
            resultSnapshotIds: data.aiResultSnapshotIds ?? [],
            resultVersions: data.aiResultVersions ?? {},
          }),
        );
        setStatus(
          hasSnapshots ? "" : "수강생이 아직 VS Code를 연동하지 않았습니다.",
        );
      } catch (error) {
        if (!disposed) {
          snapshotEtag = null;
          refreshAgain = false;
          setAiAccess((previous) => ({
            ...previous,
            diagnosableSnapshotId: null,
          }));
          setStatus(
            `${error instanceof Error ? error.message : "작업 상태 조회 실패"} · 자동 재시도합니다.`,
          );
          clearTimeout(retryTimer);
          retryTimer = setTimeout(
            () => {
              retryTimer = undefined;
              void refresh();
            },
            Math.min(30000, 1000 * 2 ** Math.min(failures++, 5)),
          );
        }
      } finally {
        refreshing = false;
        if (!disposed && refreshAgain) {
          refreshAgain = false;
          void refresh();
        }
      }
    }
    const onChanged = (event: { seatId: string }) => {
      if (event.seatId === seatId) void refresh();
    };
    const onConnect = () => {
      accessDenied = false;
      snapshotEtag = null;
      void refresh();
    };
    dashboardEvents.on("work:changed", onChanged);
    dashboardEvents.on("connect", onConnect);
    refreshWorkRef.current = () => void refresh();
    void refresh();
    // WebSocket 연결 실패/해제 상태에서만 ETag 기반 보조 폴링을 수행한다.
    const refreshInterval = setInterval(() => {
      if (
        !dashboardEvents.socketConnected &&
        !accessDenied &&
        !refreshing &&
        !retryTimer
      )
        void refresh();
    }, 10000);
    return () => {
      disposed = true;
      refreshWorkRef.current = null;
      clearInterval(refreshInterval);
      clearTimeout(retryTimer);
      controller.abort();
      dashboardEvents.off("work:changed", onChanged);
      dashboardEvents.off("connect", onConnect);
    };
  }, [seatId, connected]);

  useEffect(() => {
    const previous = editorStateRef.current;
    editorStateRef.current = { seatId, awaitingEditor, awaitingWork };
    // 좌석 전환 시에는 상위 effect가 이미 refresh()를 호출하므로 동일 좌석 내 상태 전환만 재조회한다.
    if (
      previous.seatId === seatId &&
      (previous.awaitingEditor !== awaitingEditor ||
        previous.awaitingWork !== awaitingWork)
    )
      refreshWorkRef.current?.();
  }, [seatId, awaitingEditor, awaitingWork]);

  const latestSnapshot =
    !awaitingWork &&
    !awaitingEditor &&
    liveDetail?.seatId === seatId &&
    liveDetail.sessionId === sessionId
      ? liveDetail.snapshot
      : undefined;
  const snapshot = latestSnapshot;
  return (
    <section className="lct-work-panel">
      <div className="lct-section-heading">
        <h3>
          <Monitor size={18} /> VS Code 작업 상태
        </h3>
      </div>
      {!connected ? (
        <div className="lct-work-placeholder">
          수강생 연결 후 작업 상태를 확인할 수 있습니다.
        </div>
      ) : (
        <>
          {!snapshot && (
            <div className="lct-work-placeholder">
              {status === "수강생이 아직 VS Code를 연동하지 않았습니다." &&
              awaitingWork &&
              !awaitingEditor
                ? "VS Code 실습 자료를 기다리는 중입니다. 실습 폴더가 열려 있고 신뢰 상태인지 확인해 주세요."
                : status}
            </div>
          )}
          {latestSnapshot && sessionId && (
            <div>
              <SnapshotView
                key={`live-workbench:${seatId}:${sessionId}:${liveDetail?.workspaceRevision ?? 0}`}
                snapshot={latestSnapshot}
                liveScope={{ seatId, sessionId }}
                liveTerminalCoverage={liveTerminalCoverage}
                fileCache={fileCache}
                setFileCache={setFileCache}
                explorerWidth={explorerWidth}
                onExplorerWidthChange={setExplorerWidth}
              />
            </div>
          )}
          {aiAccess.errorEvidencePending && (
            <p className="lct-work-note">
              신규 오류의 작업 정보 수신 대기 중 · 기존 스냅샷은 이전
              상태입니다.
            </p>
          )}
          {/* 분석 결과의 높이 변화가 실습 화면을 밀어내지 않도록 하단에 배치한다. */}
          <div
            className="lct-ai-analysis-slot"
            translate="no"
            hidden={!snapshot}
          >
            {snapshot && (
              <ErrorAnalysisPanel
                key={`analysis:${seatId}:${sessionId}:${snapshot.id}`}
                seatId={seatId}
                snapshot={snapshot}
                canDiagnose={aiAccess.diagnosableSnapshotId === snapshot.id}
                configured={aiAccess.configured}
                allowed={aiAccess.allowed}
                aiAccessLoaded={aiAccess.loaded}
                hasSavedResult={aiAccess.resultSnapshotIds.includes(
                  snapshot.id,
                )}
                resultVersion={aiAccess.resultVersions[snapshot.id]}
                onResultAvailable={(snapshotId, version) =>
                  setAiAccess((previous) => {
                    const hasSnapshot =
                      previous.resultSnapshotIds.includes(snapshotId);
                    if (
                      hasSnapshot &&
                      previous.resultVersions[snapshotId] === version
                    ) {
                      return previous;
                    }
                    return {
                      ...previous,
                      resultVersions: {
                        ...previous.resultVersions,
                        [snapshotId]: version,
                      },
                      resultSnapshotIds: hasSnapshot
                        ? previous.resultSnapshotIds
                        : [...previous.resultSnapshotIds, snapshotId],
                    };
                  })
                }
              />
            )}
          </div>
          {sessionId && aiAccess.allowed && (
            <DiagnosisHistory
              key={`${seatId}:${sessionId}`}
              seatId={seatId}
              sessionId={sessionId}
              revision={JSON.stringify(aiAccess.resultVersions)}
              explorerWidth={explorerWidth}
              onExplorerWidthChange={setExplorerWidth}
            />
          )}
          {status && snapshot && <p className="lct-work-note">{status}</p>}
        </>
      )}
    </section>
  );
}

// 현재 실습 화면과 분리된 불변 진단 이력 조회.
function DiagnosisHistory({
  seatId,
  sessionId,
  revision,
  explorerWidth,
  onExplorerWidthChange,
}: {
  seatId: string;
  sessionId: string;
  revision: string;
  explorerWidth: number;
  onExplorerWidthChange: (width: number) => void;
}) {
  const [items, setItems] = useState<
    {
      id: string;
      analyzedAt: string;
      errorType?: string;
      capturePending?: boolean;
    }[]
  >([]);
  const [selected, setSelected] = useState("");
  const latestId = useRef("");
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const historyTrigger = useRef<HTMLButtonElement>(null);
  const detailKey = selected ? `${seatId}:${sessionId}:${selected}` : "";
  const [detailState, setDetailState] = useState<{
    key: string;
    value: {
      analysis: Parameters<typeof getAnalysisPresentation>[0] & {
        errorType?: string;
      };
      snapshot?: WorkSnapshot & { diagnosisMissingFiles?: string[] };
      capturePending?: boolean;
    };
  } | null>(null);
  const detail =
    detailState && detailState.key === detailKey ? detailState.value : null;
  const [error, setError] = useState("");
  const [historyRevision, setHistoryRevision] = useState(0);
  useEffect(() => {
    const onChanged = (event: { seatId: string }) => {
      if (event.seatId === seatId) setHistoryRevision((value) => value + 1);
    };
    const onConnect = () => setHistoryRevision((value) => value + 1);
    dashboardEvents.on("diagnosis-history-changed", onChanged);
    dashboardEvents.on("connect", onConnect);
    return () => {
      dashboardEvents.off("diagnosis-history-changed", onChanged);
      dashboardEvents.off("connect", onConnect);
    };
  }, [seatId]);
  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ seatId, sessionId });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = false;
    // 진행 중인 이력은 실시간 이벤트가 유실되어도 응답 완료 이후 재조회한다.
    async function refreshHistory() {
      try {
        const response = await fetch(
          `/api/dashboard/diagnosis-history?${query}`,
          {
            signal: dashboardReadSignal(controller.signal),
            cache: "no-store",
          },
        );
        if (!response.ok) throw Error();
        const history: typeof items = await response.json();
        if (controller.signal.aborted) return;
        const orderedHistory = [...history].sort(
          (first, second) =>
            Date.parse(second.analyzedAt) - Date.parse(first.analyzedAt),
        );
        const newestId = orderedHistory[0]?.id ?? "";
        if (latestId.current !== newestId) {
          latestId.current = newestId;
          setSelected(newestId);
        }
        setItems(orderedHistory);
        setError("");
        pending = orderedHistory.some((item) => item.capturePending);
      } catch {
        if (!controller.signal.aborted)
          setError("진단 이력을 조회할 수 없습니다.");
      } finally {
        if (pending && !controller.signal.aborted)
          timer = setTimeout(() => void refreshHistory(), 2000);
      }
    }
    void refreshHistory();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [seatId, sessionId, revision, historyRevision]);
  const selectedItem = items.find((item) => item.id === selected);
  const selectedCapturePending = selectedItem?.capturePending;
  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    const query = new URLSearchParams({
      seatId,
      sessionId,
      analysisId: selected,
    });
    fetch(`/api/dashboard/diagnosis-history?${query}`, {
      signal: dashboardReadSignal(controller.signal, LOG_EXPORT_TIMEOUT_MS),
      cache: "no-store",
    })
      .then((response) => {
        if (!response.ok) throw Error();
        return response.json();
      })
      .then((result) => {
        if (!controller.signal.aborted) {
          setDetailState({ key: detailKey, value: result });
          setError("");
        }
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setError("진단 상세를 조회할 수 없습니다.");
      });
    return () => controller.abort();
  }, [seatId, sessionId, selected, detailKey, selectedCapturePending]);
  const presentation = detail && getAnalysisPresentation(detail.analysis);
  const errorLabels = ERROR_TYPE_LABELS;
  return (
    <section
      className="lct-work-card lct-diagnosis-history"
      aria-label="AI 오류 진단 이력"
    >
      <div className="lct-work-card-heading">
        <h4>
          <History size={17} /> AI 오류 진단 이력
        </h4>
        <span>{items.length}건</span>
      </div>
      <div className="lct-ai-content">
        <div
          className="lct-diagnosis-toolbar"
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget))
              setHistoryMenuOpen(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && historyMenuOpen) {
              event.stopPropagation();
              setHistoryMenuOpen(false);
              historyTrigger.current?.focus();
            }
          }}
        >
          <button
            ref={historyTrigger}
            type="button"
            disabled={!items.length}
            className="lct-diagnosis-select"
            aria-label="진단 이력 선택"
            aria-expanded={historyMenuOpen && !!items.length}
            onClick={() => setHistoryMenuOpen((open) => !open)}
          >
            <Clock size={16} aria-hidden="true" />
            <span>
              {selectedItem
                ? `${selectedItem.id === items[0]?.id ? "최신 · " : ""}${new Date(selectedItem.analyzedAt).toLocaleString("ko-KR")} · ${errorLabels[selectedItem.errorType ?? ""] ?? selectedItem.errorType ?? "오류 진단"}`
                : "저장된 진단 이력 없음"}
            </span>
            <ChevronDown size={16} aria-hidden="true" />
          </button>
          {historyMenuOpen && !!items.length && (
            <div
              className="lct-diagnosis-menu"
              role="group"
              aria-label="진단 이력 목록"
            >
              {items.map((item, index) => (
                <button
                  key={item.id}
                  type="button"
                  className="lct-diagnosis-option"
                  aria-pressed={item.id === selected}
                  onClick={() => {
                    setError("");
                    setSelected(item.id);
                    setHistoryMenuOpen(false);
                    historyTrigger.current?.focus();
                  }}
                >
                  <span className="lct-diagnosis-option-label">
                    <span>
                      {index === 0 ? "최신 · " : ""}
                      {new Date(item.analyzedAt).toLocaleString("ko-KR")}
                    </span>
                    <small>
                      {errorLabels[item.errorType ?? ""] ??
                        item.errorType ??
                        "오류 진단"}
                    </small>
                  </span>
                  {item.id === selected && (
                    <Check size={16} aria-hidden="true" />
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
        {error && (
          <div className="lct-ai-notice lct-ai-notice-error" role="alert">
            <AlertCircle size={16} />
            <span>{error}</span>
          </div>
        )}
        {detail && presentation && (
          <>
            <div
              className={`lct-ai-result lct-ai-result--${presentation.kind}`}
            >
              <div className="lct-ai-result-header">
                <span className="lct-ai-result-type">
                  <AlertCircle size={15} />
                  {presentation.kind === "estimated"
                    ? (errorLabels[detail.analysis.errorType ?? ""] ??
                      detail.analysis.errorType ??
                      "미분류")
                    : "원인 추정 불가"}
                </span>
                {selectedItem && (
                  <time dateTime={selectedItem.analyzedAt}>
                    <Clock size={14} />
                    {new Date(selectedItem.analyzedAt).toLocaleString("ko-KR")}
                  </time>
                )}
              </div>
              {presentation.kind === "estimated" ? (
                <>
                  <dl className="lct-ai-summary">
                    <div className="lct-ai-cause">
                      <dt>
                        <Search size={16} /> 추정 오류 원인
                      </dt>
                      <dd>{presentation.cause}</dd>
                    </div>
                    <div className="lct-ai-detail">
                      <dt>
                        <Wrench size={16} /> 해결 방법
                      </dt>
                      <dd>{presentation.solution}</dd>
                    </div>
                  </dl>
                  {presentation.warning && (
                    <div className="lct-ai-notice lct-ai-notice-error">
                      <AlertCircle size={16} />
                      <span>{presentation.warning}</span>
                    </div>
                  )}
                </>
              ) : (
                <div className="lct-ai-notice">
                  <Info size={16} />
                  <span>{presentation.message}</span>
                </div>
              )}
            </div>
            <div className="lct-diagnosis-snapshot">
              <h4>
                <Monitor size={16} /> 진단 당시 실습 상황
              </h4>
              {detail.capturePending ? (
                <div className="lct-ai-notice" role="status">
                  <Info size={16} />
                  <span>진단 당시 실습 파일을 저장하는 중입니다.</span>
                </div>
              ) : detail.snapshot ? (
                <>
                  <SnapshotView
                    key={selected}
                    snapshot={detail.snapshot}
                    hideCollectionWarnings
                    explorerWidth={explorerWidth}
                    onExplorerWidthChange={onExplorerWidthChange}
                  />
                </>
              ) : (
                <div className="lct-ai-notice">
                  <Info size={16} />
                  <span>저장된 실습 상황이 없습니다.</span>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

function SnapshotView({
  snapshot,
  hideCollectionWarnings = false,
  liveScope,
  liveTerminalCoverage,
  fileCache,
  setFileCache,
  explorerWidth,
  onExplorerWidthChange,
}: {
  snapshot: WorkSnapshot;
  hideCollectionWarnings?: boolean;
  liveScope?: { seatId: string; sessionId: string };
  liveTerminalCoverage?: WorkSnapshot["terminalCoverage"];
  fileCache?: WorkFileCache;
  setFileCache?: Dispatch<SetStateAction<WorkFileCache>>;
  explorerWidth: number;
  onExplorerWidthChange: (width: number) => void;
}) {
  const [fileSelection, setFileSelection] = useState<FileSelection | null>(
    null,
  );
  const selectDiagnostic = useCallback(
    (diagnostic: WorkSnapshot["diagnostics"][number]) => {
      setFileSelection((previous) => ({
        file: diagnostic.file,
        line: diagnostic.line ?? 1,
        cellIndex: diagnostic.cellIndex,
        severity: diagnostic.severity,
        revision: (previous?.revision ?? 0) + 1,
      }));
    },
    [],
  );
  const [selectedTerminal, setSelectedTerminal] = useState(() =>
    snapshot.trigger === "terminal_error"
      ? (snapshot.terminalExecutions?.[0]?.executionId ?? "")
      : "",
  );
  const terminalView = useMemo(
    () => getTerminalView(snapshot.terminalExecutions, selectedTerminal),
    [snapshot.terminalExecutions, selectedTerminal],
  );
  const [panel, setPanel] = useState<"problems" | "terminal">("problems");
  const [panelHeight, setPanelHeight] = useState(220);
  const terminalVersion = useMemo(
    () => getTerminalVersion(snapshot.terminalExecutions),
    [snapshot.terminalExecutions],
  );
  const [terminalObservation, setTerminalObservation] = useState(() => ({
    version: terminalVersion,
    hasViewed: false,
  }));
  const terminalVisible = panel === "terminal" && panelHeight > 0;
  // 터미널을 실제로 열었을 때만 최초 표시 및 변경 알림을 확인 처리한다.
  if (
    terminalVisible &&
    (!terminalObservation.hasViewed ||
      terminalObservation.version !== terminalVersion)
  )
    setTerminalObservation({ version: terminalVersion, hasViewed: true });
  const terminalCoverage = liveScope
    ? (liveTerminalCoverage ?? snapshot.terminalCoverage)
    : snapshot.terminalCoverage;
  const terminalNotice = getTerminalNotice({
    records: snapshot.terminalExecutions,
    coverage: terminalCoverage,
    live: Boolean(liveScope),
    visible: terminalVisible,
    hasViewed: terminalObservation.hasViewed,
    version: terminalVersion,
    seenVersion: terminalObservation.version,
  });
  const resizeStart = useRef({ y: 0, height: 0 });
  const [panelResizing, setPanelResizing] = useState(false);
  function resizePanel(height: number) {
    const maximumHeight = Math.min(
      700,
      Math.max(520, Math.min(window.innerHeight * 0.75, 1000)) - 180,
    );
    setPanelHeight(Math.max(0, Math.min(maximumHeight, height)));
  }
  function finishResize(height: number) {
    const nextHeight = height < 48 ? 0 : height;
    resizePanel(nextHeight);
  }
  function selectPanel(nextPanel: "problems" | "terminal") {
    setPanel(nextPanel);
    // 탭 전환은 공통 패널 높이를 유지하고, 활성 탭 재클릭은 접기/펼치기를 전환한다.
    if (panel === nextPanel) resizePanel(panelHeight === 0 ? 190 : 0);
  }
  return (
    <div
      className={`lct-workbench${panelResizing ? " is-panel-resizing" : ""}`}
      style={
        {
          "--lct-diagnostics-height": `${panelHeight}px`,
        } as CSSProperties
      }
    >
      <div className="lct-work-title">
        {snapshot.environment && (
          <span>VS Code {snapshot.environment.version}</span>
        )}
        <time>{new Date(snapshot.capturedAt).toLocaleString("ko-KR")}</time>
      </div>
      <ProjectPanel
        snapshot={snapshot}
        hideCollectionWarnings={hideCollectionWarnings}
        liveScope={liveScope}
        fileCache={fileCache}
        setFileCache={setFileCache}
        selection={fileSelection}
        explorerWidth={explorerWidth}
        onExplorerWidthChange={onExplorerWidthChange}
      />
      <div
        className="lct-work-diagnostics"
        style={
          {
            "--lct-diagnostics-height": `${panelHeight}px`,
          } as CSSProperties
        }
      >
        {/* 접힌 상태에서도 하단 드래그 핸들을 유지한다. */}
        <div
          className="lct-work-horizontal-splitter"
          role="separator"
          aria-label="하단 패널 높이 조절"
          aria-orientation="horizontal"
          aria-valuemin={0}
          aria-valuemax={700}
          aria-valuenow={panelHeight}
          tabIndex={0}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            resizeStart.current = {
              y: event.clientY,
              height: panelHeight,
            };
            event.currentTarget.setPointerCapture(event.pointerId);
            setPanelResizing(true);
          }}
          onPointerUp={(event) => {
            const height =
              resizeStart.current.height +
              resizeStart.current.y -
              event.clientY;
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
            finishResize(height);
            if (event.currentTarget.hasPointerCapture(event.pointerId))
              event.currentTarget.releasePointerCapture(event.pointerId);
          }}
          onLostPointerCapture={() => setPanelResizing(false)}
          onPointerCancel={() => {
            resizePanel(resizeStart.current.height);
            setPanelResizing(false);
          }}
          onPointerMove={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId))
              resizePanel(
                resizeStart.current.height +
                  resizeStart.current.y -
                  event.clientY,
              );
          }}
          onKeyDown={(event) => {
            if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
              event.preventDefault();
              finishResize(
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? 700
                    : panelHeight +
                      (event.key === "ArrowUp"
                        ? panelHeight === 0
                          ? 48
                          : 20
                        : -20),
              );
            }
          }}
        />
        <div className="lct-work-panel-content" hidden={panelHeight === 0}>
          <div className="lct-vscode-tabs" role="group" aria-label="하단 패널">
            <button
              type="button"
              aria-pressed={panel === "problems"}
              onClick={() => selectPanel("problems")}
            >
              Problems <span>{snapshot.diagnostics.length}</span>
            </button>
            <button
              type="button"
              aria-pressed={panel === "terminal"}
              onClick={() => selectPanel("terminal")}
            >
              Terminal{" "}
              {terminalNotice && (
                <span
                  className={
                    terminalNotice === "changed"
                      ? "lct-terminal-updated"
                      : terminalNotice === "output"
                        ? "lct-terminal-output-present"
                        : "lct-terminal-output-status"
                  }
                  role="status"
                  title={
                    terminalNotice === "changed"
                      ? "터미널 상태가 변경되었습니다."
                      : terminalNotice === "output"
                        ? "현재 수집된 터미널 출력이 있습니다."
                        : terminalNotice === "empty"
                          ? "현재 수집된 터미널 출력이 없습니다."
                          : "터미널 출력 수집 상태를 확인할 수 없습니다."
                  }
                >
                  {{
                    changed: "변경",
                    output: "출력 있음",
                    empty: "출력 없음",
                    unknown: "확인 불가",
                  }[terminalNotice]}
                </span>
              )}
            </button>
            {panel === "terminal" && terminalView.options.length > 0 && (
              <div className="lct-terminal-picker">
                <Terminal
                  className="lct-terminal-picker-icon"
                  size={15}
                  aria-hidden="true"
                />
                <select
                  className="lct-terminal-select"
                  aria-label="터미널 선택"
                  value={terminalView.selectedId}
                  onChange={(event) => setSelectedTerminal(event.target.value)}
                  title={
                    terminalView.options.find(
                      (option) => option.id === terminalView.selectedId,
                    )?.label
                  }
                >
                  {terminalView.options.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <ChevronDown
                  className="lct-terminal-picker-chevron"
                  size={14}
                  aria-hidden="true"
                />
              </div>
            )}
          </div>
          <div hidden={panel !== "problems"}>
            <ProblemsPanel
              diagnostics={snapshot.diagnostics}
              projectRootNames={snapshot.projectRootNames}
              onSelect={selectDiagnostic}
            />
          </div>
          <div hidden={panel !== "terminal"}>
            <TerminalPanel
              records={terminalView.visibleRecords}
              terminalCount={terminalView.count}
              coverage={terminalCoverage}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
