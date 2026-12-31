import { createHash } from "node:crypto";
import {
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  existsSync,
} from "node:fs";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { readFile } from "node:fs/promises";
import { createDiagnosisCaptureWriter } from "../storage/diagnosisCaptureStore.js";
import { writeAtomicJson } from "../storage/atomicFile.js";
import {
  appendJsonRecordAsync,
  parseJsonLines,
  readJsonRecords,
} from "../logging/jsonJournal.js";
import terminalEvidence from "../services/terminalEvidence.cjs";
const { compactTerminalOutput } = terminalEvidence;

const severities = ["errors", "warnings"];
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nullableBoolean = (value) => (typeof value === "boolean" ? value : null);
const nullableCount = (value) =>
  Number.isSafeInteger(value) && value >= 0
    ? Math.min(value, 1_000_000_000)
    : null;
const count = (value) =>
  Number.isSafeInteger(value) && value >= 0
    ? Math.min(value, 1_000_000_000)
    : 0;
const text = (value) =>
  typeof value === "string"
    ? value
        .replace(
          /["']?(?:api[_ -]?key|password|passwd|secret|token|authorization)["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*')/gi,
          "[REDACTED]",
        )
        .replace(
          /\b(?:bearer\s+|(?:api[_ -]?key|password|passwd|secret|token|authorization)\s*[:=]\s*)[^\s,;]+/gi,
          "[REDACTED]",
        )
        .replace(
          /\b(?:sk-[\w-]{8,}|gh[pousr]_[\w]+|AKIA[A-Z0-9]{16})\b/gi,
          "[REDACTED]",
        )
    : "";
const relativeFile = (value) =>
  typeof value === "string" &&
  !/^(?:[\\/]|[A-Za-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)|(?:^|[\\/])(?:\.env(?:\.|$)|\.git(?:[\\/]|$)|\.ssh(?:[\\/]|$)|.*(?:credential|secret|token|password|private[_-]?key).*|.*\.(?:pem|key|pfx|p12)$)/i.test(
    value,
  )
    ? text(value) || null
    : null;
const occurrenceId = (value) =>
  typeof value === "string" && /^[a-f0-9-]{36}$/i.test(value) ? value : null;
const diagnosticId = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/i.test(value) ? value : null;
const time = (value) =>
  typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(value).toISOString()
    : null;

const allowedSource =
  /\.(?:py|js|jsx|ts|tsx|mjs|cjs|java|c|cpp|h|hpp|cs|go|rs|rb|php|swift|kt|scala|r|sql|html|css|vue|svelte|sh|ps1|json|toml|yaml|yml|xml|md|txt|ipynb|pyi|cfg)$/i;
const excludedPath =
  /(?:^|\/)(?:node_modules|\.venv|venv|\.git|\.ssh|\.aws|\.vscode|\.idea|dist|build|__pycache__|\.ipynb_checkpoints|\.env(?:\.[^/]*)?|[^/]*(?:credential|secret|token|password|private[_-]?key)[^/]*)(?:\/|$)|\.(?:pem|key|pfx|p12|lock)$/i;

export function redactContent(value) {
  return String(value ?? "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(
      /-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g,
      (match) => "[REDACTED]" + "\n".repeat((match.match(/\n/g) || []).length),
    )
    .replace(
      /(?:["']?(?:api[_ -]?key|password|passwd|secret|token|authorization|client[_-]?secret|access[_-]?key)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+).*$/gim,
      "[REDACTED]",
    )
    .replace(
      /\b(?:bearer\s+[^\s,;]+|sk-[\w-]{8,}|gh[pousr]_[\w]+|AKIA[A-Z0-9]{16})\b/gi,
      "[REDACTED]",
    )
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(
      /([?&](?:token|key|api_key|password|signature|sig)=)[^\s&#]+/gi,
      "$1[REDACTED]",
    );
}

function redactCommand(value) {
  const command = String(value ?? "");
  if (
    /password|passwd|secret|token|authorization|api[_ -]?key|access[_ -]?key|credential|private[_-]?key|(?:^|\s)(?:-p|--password|--user|--header|-H)(?:\s|=|$)|https?:\/\/[^\s/]+@/i.test(
      command,
    )
  )
    return "[민감 명령 생략]";
  return redactContent(command);
}

// 진단 전용 전체 조회에도 일반 실습 스냅샷과 동일한 경로 제외 정책을 적용한다.
export function diagnosisFilePath(value) {
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    value.includes("\\") ||
    value.split("/").some((part) => !part || part === "." || part === "..") ||
    excludedPath.test(value) ||
    /(?:^|\/)server\/data(?:\/|$)/i.test(value)
  )
    return null;
  return relativeFile(value) === value ? value : null;
}

export function normalizeTelemetry(input) {
  if (
    input?.summaryOnly !== true ||
    input.schemaVersion !== 1 ||
    !time(input.capturedAt) ||
    !object(input.diagnostics?.counts)
  )
    return null;
  const monitor = input.monitoring;
  const monitoring = object(monitor)
    ? {
        collecting: monitor.collecting === true,
        pendingUploads: count(monitor.pendingUploads),
        collectionFailed: monitor.collectionFailed === true,
        collectionPartial: monitor.collectionPartial === true,
        droppedCaptures: count(monitor.droppedCaptures),
        recentCaptureLosses: (Array.isArray(monitor.recentCaptureLosses)
          ? monitor.recentCaptureLosses
          : []
        )
          .slice(-20)
          .filter(
            (item) =>
              object(item) &&
              time(item.capturedAt) &&
              /^[a-f0-9-]{36}$/i.test(item.id ?? "") &&
              /^[a-z_]{1,40}$/.test(item.trigger ?? "") &&
              ["queue_replaced", "queue_full", "delivery_failed"].includes(
                item.reason,
              ),
          )
          .map((item) => ({
            id: item.id,
            trigger: item.trigger,
            capturedAt: time(item.capturedAt),
            reason: item.reason,
          })),
        deliveryFailed: monitor.deliveryFailed === true,
        deliveryLossCount: count(monitor.deliveryLossCount),
        terminalCoverage: ["none", "integrated", "partial"].includes(
          monitor.terminalCoverage,
        )
          ? monitor.terminalCoverage
          : "unknown",
      }
    : undefined;
  return {
    schemaVersion: 1,
    ...(Number.isSafeInteger(input.revision) && input.revision > 0
      ? { revision: input.revision }
      : {}),
    capturedAt: time(input.capturedAt),
    diagnostics: { counts: { errors: count(input.diagnostics.counts.errors) } },
    runtimeError: input.runtimeError === true,
    errorEvidenceAt: time(input.errorEvidenceAt),
    ...(Object.hasOwn(input, "analysisTargetId")
      ? { analysisTargetId: occurrenceId(input.analysisTargetId) }
      : {}),
    ...(monitoring ? { monitoring } : {}),
  };
}

// 학생 세션 수명 동안 오류 발생별 불변 참조를 보존한다.

const MAX_ANALYSIS_EVENT_REFERENCES = 256;

export function rememberAnalysisEvent(student, metadata) {
  if (
    !metadata.hasError ||
    (!metadata.analysisTargetId && !metadata.trigger.endsWith("_error"))
  )
    return;
  const key = metadata.analysisTargetId ?? metadata.capturedAt;
  const references = (student.analysisEventReferences ??= new Map());
  const existing = references.get(key);
  if (!existing || metadata.capturedAt < existing.capturedAt) {
    if (!existing && references.size >= MAX_ANALYSIS_EVENT_REFERENCES) {
      references.delete(references.keys().next().value);
    }
    references.set(key, metadata);
  }
}

export function applyTelemetrySummary(student, input) {
  const normalized = normalizeTelemetry(input);
  if (!normalized) return { accepted: false, changed: false };
  const previous = student.telemetry;
  // 현재 확장 호스트의 순번을 우선 사용하고 구버전만 시각으로 비교한다.
  if (previous?.revision !== undefined && normalized.revision !== undefined) {
    if (normalized.revision <= previous.revision)
      return { accepted: true, changed: false };
  } else if (
    previous?.capturedAt &&
    normalized.capturedAt < previous.capturedAt &&
    normalized.revision === undefined
  ) {
    return { accepted: true, changed: false };
  }
  const changed =
    previous?.diagnostics.counts.errors !==
      normalized.diagnostics.counts.errors ||
    previous?.runtimeError !== normalized.runtimeError ||
    previous?.errorEvidenceAt !== normalized.errorEvidenceAt ||
    previous?.analysisTargetId !== normalized.analysisTargetId ||
    JSON.stringify(previous?.monitoring) !==
      JSON.stringify(normalized.monitoring);
  student.telemetry = { ...normalized, receivedAt: new Date().toISOString() };
  const references = student.analysisEventReferences;
  if (references?.size > 256) {
    const currentKey =
      normalized.analysisTargetId ?? normalized.errorEvidenceAt;
    // 현재 진단 대상 및 최근 오류 참조는 보존하고 오래된 항목만 정리한다.
    for (const key of references.keys()) {
      if (references.size <= 256) break;
      if (key !== currentKey) references.delete(key);
    }
  }
  return { accepted: true, changed };
}

export function createTelemetryStore(root, run, { nested = false } = {}) {
  // 공유 실행 폴더 내부에 실습 데이터만 별도 보관한다.
  const runDirectory = (runId) =>
    nested ? join(root, runId, "telemetry") : join(root, runId);
  const directory = root && runDirectory(run.id);
  const journalPath = (runId, seatId) =>
    join(runDirectory(runId), seatId + (nested ? ".jsonl" : ".json"));
  if (directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(directory, "session.json"),
      JSON.stringify({ ...run, schemaVersion: 2 }, null, 2),
      { flag: "wx", mode: 0o600 },
    );
  }
  const snapshotRoot = directory
    ? join(directory, "snapshots")
    : mkdtempSync(join(tmpdir(), "lct-snapshots-"));
  mkdirSync(snapshotRoot, { recursive: true, mode: 0o700 });
  const diagnosisSnapshotRoot = join(snapshotRoot, "diagnosis-snapshots");
  const snapshotPath = (student, id) =>
    join(
      snapshotRoot,
      `${createHash("sha256").update(`${student.seatId}:${student.telemetrySessionId}:${id}`).digest("hex")}.json`,
    );
  const diagnosisSnapshotPath = (student, id) =>
    join(
      diagnosisSnapshotRoot,
      `${createHash("sha256").update(`${student.seatId}:${student.telemetrySessionId}:${id}`).digest("hex")}.json`,
    );

  function loadDashboardWork(student, id) {
    return readFile(snapshotPath(student, id));
  }
  function saveDiagnosisSnapshot(student, id, snapshot) {
    mkdirSync(diagnosisSnapshotRoot, { recursive: true, mode: 0o700 });
    writeAtomicJson(diagnosisSnapshotPath(student, id), snapshot);
  }
  async function loadDiagnosisSnapshot(student, id) {
    try {
      return JSON.parse(
        await readFile(diagnosisSnapshotPath(student, id), "utf8"),
      );
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  function append(student, event) {
    if (directory)
      return appendJsonRecordAsync(journalPath(run.id, student.seatId), event);
  }
  async function recordWork(
    student,
    snapshot,
    helpRequestId,
    normalizedPath = null,
  ) {
    const destination = snapshotPath(student, snapshot.id);
    const metadata = {
      type: "work_snapshot",
      schemaVersion: 4,
      runId: run.id,
      seatId: student.seatId,
      seatNumber: student.seatNumber,
      studentSessionId: student.telemetrySessionId,
      helpRequestId,
      receivedAt: new Date().toISOString(),
      id: snapshot.id,
      capturedAt: snapshot.capturedAt,
      trigger: snapshot.trigger,
      hasError: snapshot.hasError,

      snapshotPath: `snapshots/${basename(destination)}`,
    };
    await appendJsonRecordAsync(
      directory ? journalPath(run.id, student.seatId) : destination,
      metadata,
      {
        snapshotPath: destination,
        ...(normalizedPath ? { normalizedPath } : { snapshot }),
        journal: Boolean(directory),
      },
    );
  }
  async function linkHelp(student, helpRequestId) {
    // 현재 오류가 확인되고 최신 스냅샷도 오류 상태일 때만 연결한다.
    const currentTelemetry = student.telemetry;
    const latestWork = student.workSnapshots?.[0];
    if (
      !currentTelemetry ||
      !(
        currentTelemetry.diagnostics.counts.errors > 0 ||
        currentTelemetry.runtimeError
      ) ||
      !latestWork?.hasError ||
      (currentTelemetry.errorEvidenceAt &&
        latestWork.capturedAt < currentTelemetry.errorEvidenceAt)
    )
      return;
    if (latestWork)
      await append(student, {
        type: "help_link",
        schemaVersion: 4,
        runId: run.id,
        seatId: student.seatId,
        studentSessionId: student.telemetrySessionId,
        helpRequestId,
        snapshotId: latestWork.id,
        receivedAt: new Date().toISOString(),
      });
  }
  async function restoreHelpLinks(student, request, targetRunId = run.id) {
    if (
      !directory ||
      !request.restoredFromRunId ||
      !request.restoredFromRequestId
    )
      return;
    const previousRunId = request.restoredFromRunId;
    // 복구된 호출의 원본 기록만 조회하며, 현재 좌석의 다른 오류는 연결하지 않는다.
    let records;
    try {
      const currentPath = journalPath(previousRunId, student.seatId);
      const previousPath = existsSync(currentPath)
        ? currentPath
        : join(runDirectory(previousRunId), `${student.seatId}.json`);
      const content = await readFile(previousPath, "utf8");
      records = previousPath.endsWith(".jsonl")
        ? parseJsonLines(content)
        : JSON.parse(content);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    const linkedSnapshots = new Map();
    for (const record of records) {
      if (
        record.runId !== previousRunId ||
        record.seatId !== student.seatId ||
        record.helpRequestId !== request.restoredFromRequestId
      )
        continue;
      const snapshotId =
        record.type === "help_link"
          ? record.snapshotId
          : record.type === "work_snapshot" && record.hasError
            ? record.id
            : null;
      if (!snapshotId) continue;
      const snapshotRunId = record.snapshotRunId ?? previousRunId;
      const snapshotSessionId =
        record.snapshotSessionId ?? record.studentSessionId;
      linkedSnapshots.set(`${snapshotRunId}:${snapshotId}`, {
        snapshotId,
        snapshotRunId,
        snapshotSessionId,
      });
    }
    // 원본 스냅샷의 실행 및 세션을 보존하여 연속 재시작에서도 추적할 수 있게 한다.
    for (const reference of linkedSnapshots.values()) {
      await appendJsonRecordAsync(journalPath(targetRunId, student.seatId), {
        type: "help_link",
        schemaVersion: 4,
        runId: targetRunId,
        seatId: student.seatId,
        studentSessionId: student.telemetrySessionId,
        helpRequestId: request.id,
        ...reference,
        receivedAt: new Date().toISOString(),
      });
    }
  }
  async function writePendingHelpLink(targetRunId, request) {
    if (!directory) return;
    const student = {
      seatId: request.seatId,
      telemetrySessionId: request.sessionId,
    };
    if (request.pendingLink.kind === "restore")
      return restoreHelpLinks(student, request, targetRunId);
    if (request.pendingLink.kind === "capture") {
      const id = request.pendingLink.snapshotId;
      const destination =
        targetRunId === run.id
          ? snapshotPath(student, id)
          : join(
              runDirectory(targetRunId),
              "snapshots",
              basename(snapshotPath(student, id)),
            );
      // 스냅샷 본문과 저널이 저장된 후에만 연결 기록을 확정한다.
      if (!existsSync(destination)) return targetRunId !== run.id;
      const records = readJsonRecords(journalPath(targetRunId, student.seatId));
      const reference = records.find(
        (record) =>
          record.type === "work_snapshot" &&
          record.id === id &&
          record.studentSessionId === student.telemetrySessionId,
      );
      if (!reference) return targetRunId !== run.id;
      if (reference.helpRequestId === request.id) return true;
    }
    await appendJsonRecordAsync(journalPath(targetRunId, student.seatId), {
      type: "help_link",
      schemaVersion: 4,
      runId: targetRunId,
      seatId: student.seatId,
      studentSessionId: student.telemetrySessionId,
      helpRequestId: request.id,
      snapshotId: request.pendingLink.snapshotId,
      receivedAt: new Date().toISOString(),
    });
  }
  return {
    writePendingHelpLink,
    recordWork,
    loadDashboardWork,
    createDiagnosisCapture(student) {
      // 세션이 변경되어도 이전 수집이 새 세션 경로에 저장되지 않도록 고정한다.
      const scope = {
        seatId: student.seatId,
        telemetrySessionId: student.telemetrySessionId,
      };
      return createDiagnosisCaptureWriter(diagnosisSnapshotRoot, (id) =>
        diagnosisSnapshotPath(scope, id),
      );
    },
    saveDiagnosisSnapshot,
    loadDiagnosisSnapshot,
    linkHelp,
    restoreHelpLinks,
    close() {
      if (!directory) rmSync(snapshotRoot, { recursive: true, force: true });
    },
  };
}

export function workSnapshotValidationError(input) {
  if (!object(input)) return "snapshot must be an object";
  if (input.dashboardVersion !== 1) return "unsupported dashboardVersion";
  if (typeof input.id !== "string" || !/^[a-f0-9-]{36}$/i.test(input.id))
    return "invalid snapshot id";
  if (!time(input.capturedAt)) return "invalid capturedAt";
  if (
    ![
      "connected",
      "notebook_opened",
      "file_saved",
      "live_update",
      "file_structure_changed",
      "help_requested",
      "error_resolved",
      "diagnostic_error",
      "terminal_error",
      "task_error",
      "debug_error",
      "notebook_error",
    ].includes(input.trigger)
  )
    return "invalid trigger";
  return null;
}

export function normalizeWorkSnapshot(input) {
  if (workSnapshotValidationError(input)) return null;
  return normalizeDashboardSnapshot(input);
}

function normalizeDashboardSnapshot(input) {
  const safePath = (value) => {
    const file = relativeFile(value);
    return file && !excludedPath.test(file.replace(/\\/g, "/")) ? file : null;
  };
  const workFile = (value) => {
    const file = safePath(value);
    return file && allowedSource.test(file) ? file : null;
  };
  const paths = (value, limit, validate = workFile) =>
    Array.isArray(value)
      ? [...new Set(value.map(validate).filter(Boolean))].slice(0, limit)
      : [];
  const limited = (value, max) =>
    Array.isArray(value) ? value.filter(object).slice(0, max) : [];
  const safeText = (value, max) =>
    redactContent(typeof value === "string" ? value : "").slice(0, max);

  function normalizeNotebookOutputs(cell) {
    let remainingText = 8000;
    let imageIncluded = false;
    let outputsLimited =
      cell.outputsLimited === true || (cell.outputs?.length ?? 0) > 4;
    const outputs = limited(cell.outputs, 4)
      .map((output) => {
        outputsLimited ||= (output.items?.length ?? 0) > 4;
        const items = limited(output.items, 4).flatMap((entry) => {
          if (
            entry.encoding === "base64" &&
            /^image\/(png|jpeg|gif|webp)$/.test(entry.mime) &&
            typeof entry.data === "string" &&
            entry.data.length <= 87384 &&
            /^[A-Za-z0-9+/]+={0,2}$/.test(entry.data) &&
            Buffer.from(entry.data, "base64").length <= 65536 &&
            !imageIncluded
          ) {
            imageIncluded = true;
            return [{ mime: entry.mime, encoding: "base64", data: entry.data }];
          }
          if (
            entry.encoding === "utf8" &&
            /^(text\/|application\/(json|x\.notebook\.stream\.(stdout|stderr)|vnd\.code\.notebook\.(stdout|stderr|error)))/.test(
              entry.mime,
            )
          ) {
            const data = safeText(entry.data, remainingText);
            const truncated =
              entry.truncated === true ||
              String(entry.data ?? "").length > data.length;
            remainingText -= data.length;
            outputsLimited ||= truncated;
            return data
              ? [
                  {
                    mime: entry.mime,
                    encoding: "utf8",
                    data,
                    ...(truncated ? { truncated: true } : {}),
                  },
                ]
              : [];
          }
          outputsLimited = true;
          return [];
        });
        return { items };
      })
      .filter((output) => output.items.length);
    return { outputs, ...(outputsLimited ? { outputsLimited: true } : {}) };
  }

  const safeNotebookText = (content) => {
    try {
      return JSON.stringify(JSON.parse(content), (key, value) =>
        /^(?:api[_ -]?key|password|passwd|secret|token|authorization|client[_-]?secret|access[_-]?key)$/i.test(
          key,
        )
          ? "[REDACTED]"
          : typeof value === "string"
            ? redactContent(value)
            : value,
      ).slice(0, 1024 * 1024);
    } catch {
      return safeText(content, 1024 * 1024);
    }
  };

  const target = input.analysisTarget;
  let analysisTarget = null;
  if (object(target) && occurrenceId(target.id)) {
    const base = { id: target.id, kind: target.kind };
    if (
      target.kind === "diagnostic_error" &&
      workFile(target.file) &&
      diagnosticId(target.diagnosticId)
    )
      analysisTarget = {
        ...base,
        file: workFile(target.file),
        diagnosticId: target.diagnosticId,
        line: nullableCount(target.line),
        column: nullableCount(target.column),
        cellIndex: nullableCount(target.cellIndex),
        code: safeText(target.code, 200),
        source: safeText(target.source, 200),
      };
    if (
      target.kind === "notebook_error" &&
      workFile(target.file) &&
      nullableCount(target.cellIndex) !== null
    )
      analysisTarget = {
        ...base,
        file: workFile(target.file),
        cellIndex: target.cellIndex,
      };
    if (
      target.kind === "terminal_error" &&
      occurrenceId(target.executionId) === target.id
    )
      analysisTarget = { ...base, executionId: target.executionId };
    if (target.kind === "debug_error")
      analysisTarget = {
        ...base,
        description: safeText(target.description, 2000),
        message: safeText(target.message, 2000),
      };
    if (
      target.kind === "task_error" &&
      Number.isSafeInteger(target.exitCode) &&
      target.exitCode !== 0
    )
      analysisTarget = {
        ...base,
        name: safeText(target.name, 200),
        exitCode: target.exitCode,
        ...(occurrenceId(target.relatedExecutionId) &&
        target.terminalAssociation === "matched_command_cwd_time_exit"
          ? {
              relatedExecutionId: target.relatedExecutionId,
              terminalAssociation: target.terminalAssociation,
            }
          : {}),
      };
  }

  const failedExecution = input.terminalErrorExecution;
  const taskTerminalMatch =
    input.trigger === "task_error" &&
    analysisTarget?.kind === "task_error" &&
    analysisTarget.relatedExecutionId &&
    failedExecution?.executionId === analysisTarget.relatedExecutionId &&
    failedExecution.exitCode === analysisTarget.exitCode;
  let terminalErrorExecution = null;
  if (
    (input.trigger === "terminal_error" || taskTerminalMatch) &&
    object(failedExecution) &&
    typeof failedExecution.executionId === "string" &&
    failedExecution.transcript !== true &&
    (!analysisTarget ||
      taskTerminalMatch ||
      (analysisTarget.kind === "terminal_error" &&
        failedExecution.executionId === analysisTarget.executionId)) &&
    time(failedExecution.at) &&
    time(failedExecution.at) <= time(input.capturedAt)
  ) {
    const failureOutput = compactTerminalOutput(
      safeText(failedExecution.output),
      8000,
    );
    terminalErrorExecution = {
      executionId: safeText(failedExecution.executionId, 80),
      command: redactCommand(failedExecution.command).slice(0, 4000),
      ...(typeof failedExecution.cwd === "string"
        ? { cwd: safeText(failedExecution.cwd, 2000) }
        : {}),
      at: time(failedExecution.at),
      exitCode: Number.isSafeInteger(failedExecution.exitCode)
        ? failedExecution.exitCode
        : null,
      output: failureOutput.output,
      truncated: failedExecution.truncated === true || failureOutput.truncated,
      ...(typeof failedExecution.outputIncomplete === "boolean"
        ? { outputIncomplete: failedExecution.outputIncomplete }
        : {}),
    };
  }
  return {
    dashboardVersion: 1,
    id: input.id,
    capturedAt: time(input.capturedAt),
    trigger: input.trigger,
    ...(typeof input.environment?.version === "string"
      ? {
          environment: {
            version: input.environment.version.slice(0, 32),
          },
        }
      : {}),
    hasError:
      ![
        "connected",
        "file_saved",
        "live_update",
        "file_structure_changed",
        "notebook_opened",
        "help_requested",
        "error_resolved",
      ].includes(input.trigger) ||
      input.hasError === true ||
      (Array.isArray(input.diagnostics) &&
        input.diagnostics.some((item) => item?.severity === "errors")),
    ...(analysisTarget ? { analysisTarget } : {}),
    triggerFile: safePath(input.triggerFile),
    activeFile: safePath(input.activeFile),
    openEditorFiles: paths(input.openEditorFiles, 100),
    projectFiles: paths(input.projectFiles, Infinity, safePath),
    projectFolders: paths(input.projectFolders, Infinity, safePath),
    removedPaths: paths(input.removedPaths, Infinity, safePath),
    ...(Array.isArray(input.pathRemovals)
      ? {
          pathRemovals: limited(input.pathRemovals, Infinity).flatMap(
            (item) => {
              const path = safePath(item.path),
                removedAt = time(item.removedAt);
              return path && removedAt && removedAt <= time(input.capturedAt)
                ? [{ path, removedAt }]
                : [];
            },
          ),
        }
      : {}),
    ...(occurrenceId(input.collectorGenerationId)
      ? { collectorGenerationId: input.collectorGenerationId }
      : {}),
    changedFiles: limited(input.changedFiles, Infinity).flatMap((item) => {
      const file = safePath(item.file);
      return file && Number.isSafeInteger(item.revision) && item.revision > 0
        ? [{ file, revision: item.revision }]
        : [];
    }),
    projectTruncated: input.projectTruncated === true,
    ...(input.projectUnchanged === true ? { projectUnchanged: true } : {}),
    projectScanStartedAt: time(input.projectScanStartedAt),
    projectScanCompletedAt: time(input.projectScanCompletedAt),
    ...(Array.isArray(input.workspaceRoots) &&
    input.workspaceRoots.length <= 1000
      ? {
          workspaceRoots: input.workspaceRoots.flatMap((root) => {
            if (
              !object(root) ||
              !/^[a-f0-9]{64}$/.test(root.id ?? "") ||
              (root.prefix !== "" && !safePath(root.prefix))
            )
              return [];
            return [
              {
                id: root.id,
                prefix: root.prefix === "" ? "" : safePath(root.prefix),
              },
            ];
          }),
        }
      : {}),
    projectRootNames: Array.isArray(input.projectRootNames)
      ? input.projectRootNames
          .filter((item) => typeof item === "string")
          .slice(0, 30)
          .map((item) => safeText(item, 200))
      : [],
    collectionStatus:
      input.collectionStatus === "completed" ? "completed" : "partial",
    collectionIssues: limited(input.collectionIssues, 100).map((issue) => ({
      item: safeText(issue.item, 80),
      reason: safeText(issue.reason, 80),
      file: safePath(issue.file),
    })),
    sources: limited(
      input.sources,
      Math.max(0, 8 - limited(input.notebooks, 4).length),
    )
      .filter((item) => safePath(item.file))
      .map((item) => ({
        file: safePath(item.file),
        startLine: nullableCount(item.startLine),
        totalLines: nullableCount(item.totalLines),
        content: /\.ipynb$/i.test(item.file)
          ? safeNotebookText(item.content)
          : safeText(item.content, 1024 * 1024),
        ...(typeof item.contentVersion === "string" &&
        /^[a-f0-9]{64}$/.test(item.contentVersion)
          ? { contentVersion: item.contentVersion }
          : {}),
        truncated:
          item.truncated === true ||
          (typeof item.content === "string" &&
            item.content.length > 1024 * 1024),
      })),
    diagnostics: limited(input.diagnostics, 100)
      .filter(
        (item) => workFile(item.file) && severities.includes(item.severity),
      )
      .map((item) => ({
        file: workFile(item.file),
        severity: item.severity,
        message: safeText(item.message, 4000),
        ...(item.messageTruncated === true ||
        String(item.message ?? "").length > 4000
          ? { messageTruncated: true }
          : {}),
        line: nullableCount(item.line),
        column: nullableCount(item.column),
        source: safeText(item.source, 200),
        code: safeText(item.code, 200),
        cellIndex: nullableCount(item.cellIndex),
        ...(diagnosticId(item.diagnosticId)
          ? { diagnosticId: item.diagnosticId }
          : {}),
      })),
    notebooks: limited(input.notebooks, 4)
      .filter((item) => workFile(item.file) && /\.ipynb$/i.test(item.file))
      .map((item) => ({
        file: workFile(item.file),
        totalCells: nullableCount(item.totalCells),
        ...(item.collectionIncomplete === true
          ? { collectionIncomplete: true }
          : {}),
        ...(typeof item.contentVersion === "string" &&
        /^[a-f0-9]{64}$/.test(item.contentVersion)
          ? { contentVersion: item.contentVersion }
          : {}),
        cells: limited(item.cells, 64).map((cell) => ({
          index: nullableCount(cell.index),
          ...(occurrenceId(cell.failureId)
            ? { failureId: cell.failureId }
            : {}),
          kind: cell.kind === 1 ? 1 : 2,
          ...(cell.sourceTruncated === true ||
          String(cell.document?.source ?? "").length > 8000
            ? { sourceTruncated: true }
            : {}),
          ...(cell.outputsLimited === true ? { outputsLimited: true } : {}),
          document: {
            languageId: safeText(cell.document?.languageId, 80),
            source: safeText(cell.document?.source, 8000),
          },
          executionSummary: object(cell.executionSummary)
            ? {
                success: nullableBoolean(cell.executionSummary.success),
                executionOrder: nullableCount(
                  cell.executionSummary.executionOrder,
                ),
                timing: object(cell.executionSummary.timing)
                  ? {
                      startTime: Number.isSafeInteger(
                        cell.executionSummary.timing.startTime,
                      )
                        ? cell.executionSummary.timing.startTime
                        : null,
                      endTime: Number.isSafeInteger(
                        cell.executionSummary.timing.endTime,
                      )
                        ? cell.executionSummary.timing.endTime
                        : null,
                    }
                  : null,
              }
            : null,
          ...normalizeNotebookOutputs(cell),
        })),
      })),
    terminalCoverage: ["none", "integrated", "partial"].includes(
      input.terminalCoverage,
    )
      ? input.terminalCoverage
      : "unknown",
    ...(terminalErrorExecution ? { terminalErrorExecution } : {}),
    terminalExecutions: limited(input.terminalExecutions, 6)
      .filter((item) => time(item.at) && typeof item.executionId === "string")
      .map((item) => ({
        executionId: safeText(item.executionId, 80),
        command: redactCommand(item.command).slice(0, 4000),
        cwd: safeText(item.cwd, 2000),
        shellName: safeText(item.shellName, 200),
        at: time(item.at),
        exitCode: Number.isSafeInteger(item.exitCode) ? item.exitCode : null,
        output: safeText(item.output, 24000),
        transcript: item.transcript === true,
      })),
  };
}
