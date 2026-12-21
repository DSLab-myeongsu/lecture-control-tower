import { dashboardEvents } from "../../../shared/dashboardEvents";
import {
  dashboardReadSignal,
  LIVE_SOURCE_TIMEOUT_MS,
} from "../../../shared/dashboardReadTimeout";
import { useEffect, useRef, useState } from "react";
import type { CSSProperties, PointerEvent } from "react";
import {
  Monitor,
  FileCode,
  Folder,
  AlertCircle,
  AlertTriangle,
  Terminal,
  CheckCircle2,
  ChevronDown,
  BookOpen,
  Play,
  Circle,
} from "lucide-react";
import { parseSavedNotebook } from "../utils/savedNotebook";
import MarkdownContent from "./MarkdownContent";
import ErrorAnalysisPanel from "./ErrorAnalysisPanel";
import type {
  WorkSnapshot,
  NotebookSnapshot,
  NotebookOutputItem,
} from "../../../shared/types/dashboard";
import {
  cleanTerminalOutput,
  formatTerminalExecution,
} from "../utils/terminalOutput";

import {
  getExpandedFolderPaths,
  getExplorerRevealFiles,
  getRelativeFilePath,
} from "../utils/projectPaths";

interface WorkPanelProps {
  seatId: string;
  connected: boolean;
  awaitingEditor?: boolean;
  awaitingWork?: boolean;
  helpSnapshotId?: string | null;
  selectedCall?: { snapshotId?: string };
}

const triggerLabels = {
  connected: "최초 연결",
  notebook_opened: "노트북 열기",
  live_update:"실시간 변경", file_saved: "파일 저장",
  help_requested: "조교 호출",
  error_resolved: "오류 해결",
  diagnostic_error: "진단 오류",
  terminal_error: "터미널 실행 실패",
  task_error: "작업 실행 실패",
  debug_error: "디버그 예외",
  notebook_error: "노트북 실행 오류",
};

interface FileTreeNode {
  name: string;
  path: string;
  children: FileTreeNode[];
  isFolder: boolean;
}

function buildFileTree(files: string[]): FileTreeNode[] {
  const roots: FileTreeNode[] = [];
  for (const file of files) {
    let children = roots;
    let path = "";
    const segments = file.split("/");
    segments.forEach((name, index) => {
      path = path ? `${path}/${name}` : name;
      const isFolder = index < segments.length - 1;
      let node = children.find(
        (item) => item.name === name && item.isFolder === isFolder,
      );
      if (!node) {
        node = { name, path, children: [], isFolder };
        children.push(node);
      }
      children = node.children;
    });
  }
  const sort = (nodes: FileTreeNode[]) => {
    nodes.sort(
      (first, second) =>
        Number(second.isFolder) - Number(first.isFolder) ||
        first.name.localeCompare(second.name),
    );
    nodes.forEach((node) => sort(node.children));
  };
  sort(roots);
  return roots;
}

interface FileTreeProps {
  nodes: FileTreeNode[];
  currentFile?: string;
  errorFiles: Set<string>;
  availableFiles: Set<string>;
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
  // 새 스냅샷 또는 파일 선택 시 필요한 폴더만 열고, 이전에 열린 불필요한 폴더는 닫는다.
  useEffect(() => {
    if (folderRef.current) folderRef.current.open = shouldReveal;
  }, [shouldReveal, revealKey]);
  return (
    <details ref={folderRef}>
      <summary title={node.path}>
        <ChevronDown size={13} className="lct-work-chevron" />
        <Folder size={15} />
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
            onSelect={onSelect}
            expandedPaths={expandedPaths}
            revealKey={revealKey}
          />
        ) : (
          <button
            type="button"
            title={`${node.path}${availableFiles.has(node.path) ? "" : " (본문 미수집)"}`}
            aria-pressed={node.path === currentFile}
            className={`${node.path === currentFile ? "selected" : ""}${availableFiles.has(node.path) ? "" : " unavailable"}`}
            key={node.path}
            onClick={() => onSelect(node.path)}
          >
            <FileCode size={15} />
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
  revision: number;
  cellIndex?: number | null;
}

function ProjectPanel({
  snapshot,
  liveScope,
  selection,
  explorerWidth,
  onExplorerWidthChange,
}: {
  snapshot: WorkSnapshot;
  liveScope?: { seatId: string; sessionId: string };
  selection: FileSelection | null;
  explorerWidth: number;
  onExplorerWidthChange: (width: number) => void;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const dragOffset = useRef(0);
  const [resizing, setResizing] = useState(false);

  const clampWidth = (width: number) => Math.max(20, Math.min(65, width));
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
  const files = [
    ...new Set([
      ...(snapshot.projectFiles ?? []),
      ...(snapshot.openEditorFiles ?? []),
      ...[snapshot.activeFile, snapshot.triggerFile].filter(
        (file): file is string => Boolean(file),
      ),
      ...(snapshot.notebooks ?? []).map((item) => item.file),
      ...snapshot.sources.map((source) => source.file),
      ...snapshot.diagnostics.map((item) => item.file),
    ]),
  ];
  const revealFiles = getExplorerRevealFiles(snapshot, selectedFile);
  const currentFile = revealFiles.find((file) => files.includes(file));
  const errorFiles = new Set(
    snapshot.diagnostics
      .filter((item) => item.severity === "errors")
      .map((item) => item.file),
  );
  const expandedPaths = getExpandedFolderPaths(revealFiles);
  const revealKey = JSON.stringify([
    snapshot.id,
    selectedFile,
    selection?.revision,
    [...expandedPaths].sort(),
  ]);
  const displayFile = currentFile
    ? getRelativeFilePath(currentFile, snapshot.projectRootNames)
    : "소스 코드";
  const capturedSource = snapshot.sources.find(
    (item) => item.file === currentFile,
  );
  const [livePage, setLivePage] = useState<{ file: string; startLine: number }>(
    { file: "", startLine: 1 },
  );
  const [liveResult, setLiveResult] = useState<{
    key: string;
    source?: WorkSnapshot["sources"][number];
    error?: string;
  } | null>(null);
  const liveStart = livePage.file === currentFile ? livePage.startLine : 1;
  const liveKey = JSON.stringify([
    liveScope?.seatId,
    liveScope?.sessionId,
    snapshot.id,
    currentFile,
    liveStart,
  ]);
  const canReadLive = Boolean(
    liveScope &&
    currentFile &&
    !capturedSource &&
    !snapshot.notebooks?.some((item) => item.file === currentFile) &&
    snapshot.projectFiles?.includes(currentFile),
  );
  const liveSeatId = liveScope?.seatId;
  const liveSessionId = liveScope?.sessionId;
  useEffect(() => {
    if (!canReadLive || !currentFile || !liveSeatId || !liveSessionId) return;
    const controller = new AbortController();
    const query = new URLSearchParams({
      seatId: liveSeatId,
      sessionId: liveSessionId,
      snapshotId: snapshot.id,
      file: currentFile,
      startLine: String(liveStart),
    });
    void fetch(`/api/dashboard/live-source?${query}`, {
      cache: "no-store",
      signal: dashboardReadSignal(controller.signal, LIVE_SOURCE_TIMEOUT_MS),
    })
      .then(async (response) => {
        if (!response.ok) throw Error("파일을 조회할 수 없습니다.");
        const source = await response.json();
        if (!controller.signal.aborted && source.file === currentFile)
          setLiveResult({ key: liveKey, source });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setLiveResult({ key: liveKey, error: "파일을 조회할 수 없습니다." });
      });
    return () => controller.abort();
  }, [
    canReadLive,
    currentFile,
    liveSeatId,
    liveSessionId,
    snapshot.id,
    liveStart,
    liveKey,
  ]);
  const liveSource =
    canReadLive && liveResult?.key === liveKey ? liveResult.source : undefined;
  const source = capturedSource ?? liveSource;
  const liveNextLine =
    liveStart +
    Math.min(100, Math.max(1, liveSource?.content.split("\n").length ?? 1));
  const notebook =
    snapshot.notebooks?.find((item) => item.file === currentFile) ??
    (source && !source.truncated
      ? parseSavedNotebook(source.file, source.content)
      : undefined);
  const errorLines = new Set(
    snapshot.diagnostics
      .filter((item) => item.file === currentFile && item.severity === "errors")
      .map((item) => item.line),
  );
  const selectedLine = diagnosticSelected ? selection.line : null;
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
  ]);
  return (
    <section className="lct-work-card">
      <div className="lct-work-card-heading">
        <h4>
          <Folder size={17} /> 프로젝트 구조
        </h4>
        <span>{files.length}개 파일</span>
      </div>
      <div
        ref={bodyRef}
        className={`lct-work-body${resizing ? " is-resizing" : ""}`}
        style={{ "--lct-explorer-width": `${explorerWidth}%` } as CSSProperties}
      >
        <nav
          className="lct-work-explorer"
          tabIndex={0}
          aria-label="프로젝트 구조"
        >
          {files.length ? (
            <FileTree
              nodes={buildFileTree(files)}
              currentFile={currentFile}
              errorFiles={errorFiles}
              expandedPaths={expandedPaths}
              revealKey={revealKey}
              availableFiles={
                new Set([
                  ...snapshot.sources.map((item) => item.file),
                  ...(snapshot.notebooks ?? []).map((item) => item.file),
                ])
              }
              onSelect={(file) =>
                setManualSelection({ file, revision: selection?.revision ?? 0 })
              }
            />
          ) : (
            <p className="lct-work-empty">수집된 파일 없음</p>
          )}
          {snapshot.projectTruncated && (
            <p className="lct-work-note">일부 파일 목록만 수집됨</p>
          )}
        </nav>
        <div
          className="lct-work-splitter"
          role="separator"
          aria-label="프로젝트 구조 너비 조절"
          aria-orientation="vertical"
          aria-valuemin={20}
          aria-valuemax={65}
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
                  ? explorerWidth + 2
                  : event.key === "Home"
                    ? 20
                    : event.key === "End"
                      ? 65
                      : null;
            if (nextWidth !== null) {
              event.preventDefault();
              onExplorerWidthChange(clampWidth(nextWidth));
            }
          }}
        />
        <div className="lct-work-editor">
          <div className="lct-work-file-heading">
            {notebook ? <BookOpen size={16} /> : <FileCode size={16} />}
            <span title={displayFile}>
              {displayFile}
              {liveSource ? " · 현재 파일" : ""}
            </span>
            {liveSource && currentFile && (
              <div className="lct-actions">
                <button
                  type="button"
                  disabled={liveStart <= 1}
                  onClick={() =>
                    setLivePage({
                      file: currentFile,
                      startLine: Math.max(1, liveStart - 100),
                    })
                  }
                >
                  이전
                </button>
                <button
                  type="button"
                  disabled={liveNextLine > (liveSource.totalLines ?? 0)}
                  onClick={() =>
                    setLivePage({
                      file: currentFile,
                      startLine: liveNextLine,
                    })
                  }
                >
                  다음
                </button>
              </div>
            )}
          </div>
          <div
            className={`lct-work-code${notebook ? " lct-work-code-notebook" : ""}`}
            ref={codeRef}
            key={currentFile}
            tabIndex={0}
            aria-label="소스 코드"
          >
            {notebook ? (
              <NotebookView
                diagnostics={snapshot.diagnostics.filter(
                  (item) => item.file === currentFile,
                )}
                notebook={notebook}
                selectedCellIndex={
                  diagnosticSelected ? selection.cellIndex : null
                }
                selectedLine={selectedLine}
              />
            ) : source && source.content === "" ? (
              <p className="lct-work-empty">파일 내용 없음</p>
            ) : source ? (
              source.content.split("\n").map((line, index) => {
                const lineNumber = (source.startLine ?? 1) + index;
                return (
                  <div
                    key={lineNumber}
                    data-line={lineNumber}
                    className={`lct-work-line${!liveSource && errorLines.has(lineNumber) ? " has-error" : ""}${!liveSource && selectedLine === lineNumber ? " focused" : ""}`}
                  >
                    <span>{lineNumber}</span>
                    <code>
                      <NotebookCodeLine
                        line={line}
                        language={currentFile?.endsWith(".py") ? "python" : ""}
                      />
                    </code>
                  </div>
                );
              })
            ) : (
              <p className="lct-work-empty">
                {canReadLive
                  ? liveResult?.key === liveKey
                    ? liveResult.error
                    : "파일 조회 중"
                  : currentFile
                    ? "수집 대상이 아니거나 조회할 수 없는 파일"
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
  if (
    item.encoding === "base64" &&
    /^image\/(png|jpeg|gif|webp)$/.test(item.mime) &&
    /^[A-Za-z0-9+/=]+$/.test(item.data)
  )
    return (
      <img
        className="lct-notebook-image"
        src={`data:${item.mime};base64,${item.data}`}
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
// Python의 기본 토큰만 강조하며, 원본 소스는 React 텍스트로 안전하게 표시한다.
function NotebookCodeLine({
  line,
  language,
}: {
  line: string;
  language: string;
}) {
  if ((language ?? "").toLowerCase() !== "python") return <>{line || " "}</>;
  const tokens = line.split(
    /(#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:and|as|assert|async|await|break|class|continue|def|del|elif|else|except|False|finally|for|from|global|if|import|in|is|lambda|None|nonlocal|not|or|pass|raise|return|True|try|while|with|yield)\b|\b\d+(?:\.\d+)?\b)/g,
  );
  return (
    <>
      {tokens.map((token, index) => {
        if (index % 2 === 0) return token;
        const type = token.startsWith("#")
          ? "comment"
          : /^["']/.test(token)
            ? "string"
            : /^\d/.test(token)
              ? "number"
              : "keyword";
        return (
          <span className={`lct-notebook-token-${type}`} key={index}>
            {token}
          </span>
        );
      })}
      {!line && " "}
    </>
  );
}

function NotebookView({
  notebook,
  selectedCellIndex,
  selectedLine,
  diagnostics,
}: {
  diagnostics: WorkSnapshot["diagnostics"];
  notebook: NotebookSnapshot;
  selectedCellIndex?: number | null;
  selectedLine?: number | null;
}) {
  return (
    <div className="lct-notebook">
      <div className="lct-notebook-kernel">
        <span>
          <BookOpen size={15} /> Notebook
        </span>
      </div>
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
          const sourceLines = source.split("\n");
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
                          className={`lct-work-line${diagnostics.some((item) => item.severity === "errors" && item.cellIndex === cell.index && item.line === index + 1) ? " has-error" : ""}${isSelected && selectedLine === index + 1 ? " focused" : ""}`}
                          data-line={index + 1}
                          key={index}
                        >
                          <span>{index + 1}</span>
                          <code>
                            <NotebookCodeLine
                              line={line}
                              language={cell.document.languageId}
                            />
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
}

function ProblemsPanel({
  diagnostics,
  projectRootNames,
  onSelect,
}: {
  diagnostics: WorkSnapshot["diagnostics"];
  projectRootNames?: string[];
  onSelect: (file: string, line: number, cellIndex?: number | null) => void;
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
            <details key={file} open>
              <summary className="lct-vscode-problem-file">
                <ChevronDown size={14} />
                <FileCode size={15} />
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
                    key={`${item.file}:${item.line}:${index}`}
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
                      onSelect(item.file, item.line ?? 1, item.cellIndex);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onSelect(item.file, item.line ?? 1, item.cellIndex);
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
            </details>
          ))
        ) : (
          <p className="lct-work-empty">
            <CheckCircle2 size={18} /> 진단 없음
          </p>
        )}
      </div>
    </section>
  );
}

function TerminalPanel({ snapshot }: { snapshot: WorkSnapshot }) {
  const executions = (snapshot.terminalExecutions ?? [])
    .map((record) => ({
      ...record,
      ...(record.transcript
        ? { commandLine: "", output: cleanTerminalOutput(record.output) }
        : formatTerminalExecution(record)),
    }))
    .sort((first, second) => Date.parse(first.at) - Date.parse(second.at));
  const [selectedTerminal, setSelectedTerminal] = useState(
    snapshot.trigger === "terminal_error"
      ? (snapshot.terminalExecutions?.[0]?.executionId ?? "")
      : "",
  );
  const visibleExecutions = executions.some((record) => record.transcript)
    ? [
        executions.find((record) => record.executionId === selectedTerminal) ??
          executions[executions.length - 1],
      ].filter(Boolean)
    : executions;
  return (
    <section className="lct-work-card">
      <div className="lct-work-card-heading">
        <h4>
          <Terminal size={17} /> Terminal
        </h4>
        <span>터미널 {executions.length}개</span>
      </div>
      <div className="lct-work-output" tabIndex={0} aria-label="터미널 출력">
        {executions.length > 1 &&
          executions.some((record) => record.transcript) && (
            <select
              aria-label="터미널 선택"
              value={visibleExecutions[0]?.executionId ?? ""}
              onChange={(event) => setSelectedTerminal(event.target.value)}
            >
              {executions.map((record) => (
                <option key={record.executionId} value={record.executionId}>
                  {record.shellName || "Terminal"}
                </option>
              ))}
            </select>
          )}
        {visibleExecutions.length ? (
          visibleExecutions.map(({ executionId, commandLine, output }) => (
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
}

export default function StudentWorkPanel({
  seatId,
  connected,
  helpSnapshotId,
  awaitingEditor,
  awaitingWork,
  selectedCall,
}: WorkPanelProps) {
  const [explorerWidth, setExplorerWidth] = useState(27);
  const [items, setItems] = useState<
    Pick<WorkSnapshot, "id" | "capturedAt" | "trigger">[]
  >([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{
    seatId: string;
    sessionId: string;
    snapshot: WorkSnapshot;
  } | null>(null);
  const [detailStatus, setDetailStatus] = useState("");
  const [selection, setSelection] = useState<{
    call: WorkPanelProps["selectedCall"];
    id: string;
  }>();
  const selectedId = selection && selection.call === selectedCall
    ? selection.id
    : selectedCall?.snapshotId ?? "";
  function setSelectedId(id: string) {
    setSelection({ call: selectedCall, id });
  }
  const [aiAccess, setAiAccess] = useState({
    configured: false,
    allowed: false,
    errorEvidencePending: false,
    diagnosableSnapshotId: null as string | null,
    resultSnapshotIds: [] as string[],
    resultVersions: {} as Record<string, string>,
  });
  const [status, setStatus] = useState(
    "VS Code에서 첫 실습 자료를 받는 중이에요. 실습 폴더와 공유 설정을 확인해 주세요.",
  );
  useEffect(() => {
    if (!connected) return;
    let disposed = false;
    let refreshing = false;
    let refreshAgain = false;
    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    let snapshotEtag: string | null = null;
    let hasSnapshots = false;

    async function refresh() {
      if (disposed) return;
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
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(90000),
          ]),
          headers: snapshotEtag ? { "If-None-Match": snapshotEtag } : {},
        });
        if (disposed) return;
        if (response.status === 304) {
          failures = 0;
          setStatus(
            hasSnapshots
              ? ""
              : "VS Code에서 첫 실습 자료를 받는 중이에요. 실습 폴더와 공유 설정을 확인해 주세요.",
          );
          return;
        }
        if (response.status === 403) {
          snapshotEtag = null;
          hasSnapshots = false;
          setSessionId(null);
          setDetail(null);
          setItems([]);
          setStatus("서버 PC의 로컬 대시보드에서만 열람할 수 있습니다.");
          return;
        }
        if (!response.ok)
          throw new Error(`작업 스냅샷 조회 실패 (HTTP ${response.status})`);
        const data: {
          items: Pick<WorkSnapshot, "id" | "capturedAt" | "trigger">[];
          sessionId: string | null;
          aiConfigured?: boolean;
          aiAllowed?: boolean;
          errorEvidencePending?: boolean;
          aiDiagnosableSnapshotId?: string | null;
          aiResultSnapshotIds?: string[];
          aiResultVersions?: Record<string, string>;
        } = await response.json();
        if (disposed) return;
        snapshotEtag = response.headers.get("ETag");
        failures = 0;
        hasSnapshots = data.items.length > 0;
        setSessionId(data.sessionId);

        setItems(data.items);
        setAiAccess({
          configured: data.aiConfigured === true,
          allowed: data.aiAllowed === true,
          errorEvidencePending: data.errorEvidencePending === true,
          diagnosableSnapshotId: data.aiDiagnosableSnapshotId ?? null,
          resultSnapshotIds: data.aiResultSnapshotIds ?? [],
          resultVersions: data.aiResultVersions ?? {},
        });
        setStatus(
          hasSnapshots
            ? ""
            : "VS Code에서 첫 실습 자료를 받는 중이에요. 실습 폴더와 공유 설정을 확인해 주세요.",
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
      snapshotEtag = null;
      void refresh();
    };
    dashboardEvents.on("work:changed", onChanged);
    dashboardEvents.on("connect", onConnect);
    void refresh();
    // 누락된 SSE 알림은 ETag를 이용한 정기 조회로 보완한다.
    const refreshInterval = setInterval(() => {
      if (!refreshing && !retryTimer) void refresh();
    }, 10000);
    return () => {
      disposed = true;
      clearInterval(refreshInterval);
      clearTimeout(retryTimer);
      controller.abort();
      dashboardEvents.off("work:changed", onChanged);
      dashboardEvents.off("connect", onConnect);
    };
  }, [seatId, connected]);

  const activeSnapshotId = (
    items.find((item) => item.id === selectedId) ?? items[0]
  )?.id;
  // 선택 변경 시 이전 상세 정보 요청을 취소한다.
  useEffect(() => {
    if (!connected || !sessionId || !activeSnapshotId) return;
    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let failures = 0;
    async function loadDetail() {
      if (controller.signal.aborted) return;
      setDetailStatus("작업 상태를 불러오는 중입니다.");
      try {
        const query = new URLSearchParams({
          seatId,
          view: "detail",
          sessionId: sessionId!,
          snapshotId: activeSnapshotId!,
        });
        const response = await fetch(`/api/dashboard/work-snapshots?${query}`, {
          cache: "no-store",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(90000),
          ]),
        });
        if (!response.ok)
          throw new Error(`작업 상세 조회 실패 (HTTP ${response.status})`);
        const snapshot: WorkSnapshot = await response.json();
        if (!controller.signal.aborted) {
          setDetail({ seatId, sessionId: sessionId!, snapshot });
          setDetailStatus("");
        }
      } catch (error) {
        if (controller.signal.aborted) return;
        setDetailStatus(
          `${error instanceof Error ? error.message : "작업 상세 조회 실패"} · 자동 재시도합니다.`,
        );
        retryTimer = setTimeout(
          () => void loadDetail(),
          Math.min(30000, 1000 * 2 ** Math.min(failures++, 5)),
        );
      }
    }
    queueMicrotask(() => {
      if (!controller.signal.aborted) {
        setDetail(null);
        void loadDetail();
      }
    });
    return () => {
      controller.abort();
      clearTimeout(retryTimer);
    };
  }, [seatId, connected, sessionId, activeSnapshotId]);
  const snapshot =
    detail &&
    detail.seatId === seatId &&
    detail.sessionId === sessionId &&
    detail.snapshot.id === activeSnapshotId
      ? detail.snapshot
      : undefined;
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
          <div className="lct-work-toolbar">
            <button type="button" className="help-snapshot-button" aria-pressed={!selectedId} onClick={()=>setSelectedId("")}>현재 실습 상태</button>
            {helpSnapshotId &&
              items.some((item) => item.id === helpSnapshotId) && (
                <button
                  type="button"
                  className="help-snapshot-button"
                  aria-pressed={selectedId === helpSnapshotId}
                  onClick={() => setSelectedId(helpSnapshotId)}
                >
                  호출 당시 자료 보기
                </button>
              )}
            <select
              aria-label="작업 상태 이력"
              value={
                items.some((item) => item.id === selectedId) ? selectedId : ""
              }
              onChange={(event) => setSelectedId(event.target.value)}
            >
              <option value="">최신 작업 상태</option>
              {items.map((item) => (
                <option key={item.id} value={item.id}>
                  {triggerLabels[item.trigger]}
                  {item.id === helpSnapshotId &&
                  item.trigger !== "help_requested"
                    ? " (조교 호출)"
                    : ""}{" "}
                  · {new Date(item.capturedAt).toLocaleString("ko-KR")}
                </option>
              ))}
            </select>
          </div>
          {aiAccess.errorEvidencePending && (
            <p className="lct-work-note">
              신규 오류의 작업 정보 수신 대기 중 · 기존 스냅샷은 이전
              상태입니다.
            </p>
          )}
          {/* 고정된 분석 영역에서 선택된 스냅샷의 패널만 교체한다. */}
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
                hasSavedResult={aiAccess.resultSnapshotIds.includes(
                  snapshot.id,
                )}
                resultVersion={aiAccess.resultVersions[snapshot.id]}
                onResultAvailable={(snapshotId, version) =>
                  setAiAccess((previous) => ({
                    ...previous,
                    resultVersions: {
                      ...previous.resultVersions,
                      [snapshotId]: version,
                    },
                    resultSnapshotIds: [
                      ...new Set([...previous.resultSnapshotIds, snapshotId]),
                    ],
                  }))
                }
              />
            )}
          </div>
          {!snapshot ? (
            <div className="lct-work-placeholder">
              {detailStatus || (!items.length && status.startsWith("VS Code") && awaitingEditor
                ? "VS Code 미연결 · 플로팅에서 실습 공유를 선택한 뒤 VS Code를 열어 주세요."
                : !items.length && status.startsWith("VS Code") && awaitingWork
                  ? "VS Code 연결됨 · 신뢰한 실습 폴더를 열면 자료가 자동으로 표시돼요."
                  : status)}
            </div>
          ) : (
            <>
              {awaitingWork && (
                <p className="lct-work-note">
                  이전에 받은 자료예요. 새 자료는 신뢰한 실습 폴더를 열면 표시돼요.
                </p>
              )}
              {status && <p className="lct-work-note">{status}</p>}
              <SnapshotView
                key={`workbench:${seatId}:${sessionId}:${snapshot.id}`}
                snapshot={snapshot}
                liveScope={
                  !awaitingWork && sessionId && items[0]?.id === snapshot.id
                    ? { seatId, sessionId }
                    : undefined
                }
                explorerWidth={explorerWidth}
                onExplorerWidthChange={setExplorerWidth}
              />
            </>
          )}
        </>
      )}
    </section>
  );
}

function SnapshotView({
  snapshot,
  liveScope,
  explorerWidth,
  onExplorerWidthChange,
}: {
  snapshot: WorkSnapshot;
  liveScope?: { seatId: string; sessionId: string };
  explorerWidth: number;
  onExplorerWidthChange: (width: number) => void;
}) {
  const [fileSelection, setFileSelection] = useState<FileSelection | null>(
    null,
  );
  const [panel, setPanel] = useState<"problems" | "terminal">("problems");
  return (
    <div className="lct-workbench">
      <div className="lct-work-title">
        <span>수집 당시 작업 상태 · {triggerLabels[snapshot.trigger]}</span>
        {snapshot.environment && <span>VS Code {snapshot.environment.version} · {snapshot.environment.interpreter}</span>}
        <time>{new Date(snapshot.capturedAt).toLocaleString("ko-KR")}</time>
      </div>
      <ProjectPanel
        snapshot={snapshot}
        liveScope={liveScope}
        selection={fileSelection}
        explorerWidth={explorerWidth}
        onExplorerWidthChange={onExplorerWidthChange}
      />
      <div className="lct-work-diagnostics">
        <div className="lct-vscode-tabs" role="group" aria-label="하단 패널">
          <button
            type="button"
            aria-pressed={panel === "problems"}
            onClick={() => setPanel("problems")}
          >
            Problems <span>{snapshot.diagnostics.length}</span>
          </button>
          <button
            type="button"
            aria-pressed={panel === "terminal"}
            onClick={() => setPanel("terminal")}
          >
            Terminal
          </button>
        </div>
        {panel === "problems" ? (
          <ProblemsPanel
            diagnostics={snapshot.diagnostics}
            projectRootNames={snapshot.projectRootNames}
            onSelect={(file, line, cellIndex) =>
              setFileSelection((previous) => ({
                file,
                line,
                cellIndex,
                revision: (previous?.revision ?? 0) + 1,
              }))
            }
          />
        ) : (
          <TerminalPanel snapshot={snapshot} />
        )}
      </div>
    </div>
  );
}
