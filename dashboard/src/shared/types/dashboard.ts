export interface SeatPosition {
  id: string;
  column: number;
  row: number;
  seatNumber?: number;
}

export interface Seat extends SeatPosition {
  seatNumber: number;
  label: string;
}

export type SeatArea = "onsite" | "online";

export interface SeatLayoutSnapshot {
  revision: number;
  labelRevision?: number;
  gridRows: number;
  gridColumns: number;
  nextSeatId: number;
  seatPositions: SeatPosition[];
}

export interface StudentStatus {
  floating?: boolean;
  editorConnected?: boolean;
  editorWorkReady?: boolean;
  helpCapture?:
    | { status: "pending" | "unavailable" }
    | { status: "received"; capturedAt: string };
  seatNumber: number;
  isConnected: boolean;
  isRecovering?: boolean;
  sessionId?: string;
  screenShareAvailable?: boolean;
  screenShareRequestState?: string | null;
  screenShareOperationId?: string | null;
  hasHelpRequest: boolean;
  activeHelpRequestId: string | null;
  hasError: boolean;
  telemetrySummary?: {
    counts: DiagnosticCounts;
    runtimeError?: boolean;
    monitoring?: {
      collecting: boolean;
      pendingUploads: number;
      collectionFailed: boolean;
      collectionPartial?: boolean;
      droppedCaptures?: number;
      recentCaptureLosses?: {
        id: string;
        trigger: string;
        capturedAt: string;
        reason: string;
      }[];
      deliveryFailed: boolean;
      deliveryLossCount?: number;
      terminalCoverage: "none" | "integrated" | "partial" | "unknown";
    };
    receivedAt: string;
  } | null;
}

export interface OnlineQuestion {
  tags?: string[];
  tagRevision?: number;
  presentedAt?: string | null;
  presentationRevision?: number;
  kind?: "question" | "professor";
  attached?: boolean;
  anonymous?: boolean;
  cancelled?: boolean;
  id: string;
  seatId: string;
  seatNumber: number;
  text: string;
  askedAt: string;
  answer: string | null;
  answeredAt: string | null;
}

export type HelpRequestStatus =
  "pending" | "in_progress" | "completed" | "cancelled";

export interface HelpRequest {
  attached?: boolean;
  errorType?: string;
  captureNote?: string;
  labeledAt?: string | null;
  labelUpdatedAt?: string | null;
  labelRevision?: number;
  id: string;
  seatId: string;
  seatNumber: number;
  status: HelpRequestStatus;
  revision: number;
  requeuedAt?: string;
  restoredAt?: string;
  restoredFromRunId?: string;
  restoredFromRequestId?: string;
  captureSnapshotId?: string | null;
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  cancelReason?: string;
  errorRelated: boolean | null;
  reason: string;
  notes: string;
  recordUpdatedAt: string | null;
}

export type ActivityLogType =
  | "student_connected"
  | "student_disconnected"
  | "error_analysis"
  | "student_question"
  | "help_capture"
  | "help_completed";

interface ActivityLogAnalysis {
  model?: string | null;
  errorType?: string | null;
  estimatedCause?: string | null;
  solution?: string | null;
  validationStatus?: string | null;
  snapshotId?: string;
  trigger?: string;
  helpRequestId?: string;
}

interface ActivityLogCaptureLabel {
  errorType: string;
  captureNote: string;
  labeledAt: string | null;
  labelUpdatedAt: string | null;
}

interface ActivityLogSupportRecord {
  errorRelated: boolean | null;
  reason: string;
  notes: string;
  completedAt: string | null;
  recordUpdatedAt: string | null;
}

export interface ActivityLog {
  id: string;
  type: ActivityLogType;
  seatId: string;
  seatNumber: number;
  occurredAt: string;
  detail: string;
  helpRequestId?: string;
  attached?: boolean;
  attachmentId?: string;
  attachmentPath?: string;
  analysis?: ActivityLogAnalysis;
  captureLabel?: ActivityLogCaptureLabel;
  supportRecord?: ActivityLogSupportRecord;
  level: "info" | "warn";
  source: "connection" | "analysis" | "question" | "help";
}

export interface ServerRun {
  id: string;
  startedAt: string;
  lectureName?: string;
  lectureId?: string;
}

export interface ActivityLogPage {
  run: ServerRun;
  items: ActivityLog[];
  summary: {
    total: number;
    connected: number;
    disconnected: number;
    analysis: number;
    questions: number;
    helpCaptures: number;
    helpCompleted: number;
    warnings: number;
  };
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface HelpRequestRun {
  id: string;
  startedAt: string | null;
}

interface DiagnosticCounts {
  errors: number;
}

export interface WorkSnapshot {
  environment?: { version: string };
  id: string;
  capturedAt: string;
  trigger:
    | "connected"
    | "notebook_opened"
    | "notebook_error"
    | "live_update"
    | "file_saved"
    | "file_structure_changed"
    | "help_requested"
    | "error_resolved"
    | "diagnostic_error"
    | "terminal_error"
    | "task_error"
    | "debug_error";
  triggerFile: string | null;
  activeFile: string | null;
  openEditorFiles?: string[] | null;
  projectFiles?: string[];
  projectFolders?: string[];
  removedPaths?: string[];
  collectorGenerationId?: string;
  changedFiles?: { file: string; revision: number }[];
  projectFileObservedAt?: Record<string, string>;
  projectFileOrigins?: Record<string, string>; // 실시간 탐색기 전용 조회 근거
  projectRootNames?: string[];
  workspaceRoots?: { id: string; prefix: string }[];
  pathRemovals?: { path: string; removedAt: string }[];
  notebooks?: NotebookSnapshot[];
  projectScanStartedAt?: string | null;
  projectScanCompletedAt?: string | null;
  projectTruncated?: boolean | null;
  projectUnchanged?: boolean;
  sources: {
    file: string;
    startLine: number | null;
    totalLines: number | null;
    content: string;
    truncated: boolean | null;
    contentVersion?: string;
  }[];
  diagnostics: {
    file: string;
    severity: "errors" | "warnings" | "information" | "hints";
    cellIndex?: number | null;
    diagnosticId?: string;
    message: string;
    line: number | null;
    column?: number | null;
    source?: string;
    code?: string;
  }[];
  terminalCoverage?: "none" | "integrated" | "partial" | "unknown";
  terminalExecutions?: {
    executionId: string;
    command: string;
    cwd?: string;
    shellName?: string;
    transcript?: boolean;
    at: string;
    exitCode: number | null;
    output: string;
  }[];
  collectionIssues?: { item: string; reason: string; file: string | null }[];
  collectionStatus?: "completed" | "partial";
}

export interface NotebookOutputItem {
  mime: string;
  encoding: string;
  data: string;
}
export interface NotebookSnapshot {
  file: string;
  collectionIncomplete?: boolean;
  totalCells?: number | null;
  contentVersion?: string;
  cells: {
    index: number;
    kind: number;
    document: { source: string; languageId: string };
    executionSummary?: {
      executionOrder?: number;
      success?: boolean;
      timing?: { startTime: number; endTime: number };
    };
    outputs: { items: NotebookOutputItem[] }[];
  }[];
}
