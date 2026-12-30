import { journalRunRoot } from "../storage/runPaths.js";
import { createHash, randomUUID } from "node:crypto";
import { validLectureName } from "../repositories/lectureSettings.js";
import { RequestBodyError } from "../http/json.js";
import {
  mkdirSync,
  writeFileSync,
  readdirSync,
  readFileSync,
  existsSync,
  rmSync,
  statSync,
} from "node:fs";
import { writeAtomicJson } from "../storage/atomicFile.js";
import { join } from "node:path";
import {
  appendJsonRecord,
  readJsonRecords,
  writeJsonRecords,
} from "./jsonJournal.js";

const EVENT_LABELS = {
  student_connected: "수강생 연결",
  student_disconnected: "수강생 연결 해제",
  error_analysis: "실습 오류 분석",
  student_question: "수강생 질문",
  help_capture: "조교 호출 캡처",
  help_completed: "지원 완료",
};

const EVENT_SOURCES = {
  student_connected: "connection",
  student_disconnected: "connection",
  error_analysis: "analysis",
  student_question: "question",
  help_capture: "help",
  help_completed: "help",
};

function normalizeLog({
  studentName: _studentName,
  clientId: _clientId,
  id,
  type,
  occurredAt,
  seatId,
  seatNumber,
  detail = "",
  ...rest
}) {
  const timeout =
    type === "student_disconnected" && detail?.includes("응답 시간 초과");
  return {
    id,
    type,
    level: timeout ? "warn" : "info",
    source: EVENT_SOURCES[type] ?? "connection",
    occurredAt,
    seatId,
    seatNumber: seatNumber ?? Number(String(seatId ?? "").match(/(\d+)$/)?.[1]),
    detail,
    ...rest,
  };
}

function deduplicateLogs(entries) {
  const latestById = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.id !== "string") continue;
    latestById.set(entry.id, entry);
  }
  return [...latestById.values()];
}

function formatHelpCompletedDetail(request) {
  const lines = [];
  if (request.errorRelated === true) lines.push("오류 관련: 예");
  else if (request.errorRelated === false) lines.push("오류 관련: 아니오");
  if (request.reason) lines.push(`사유: ${request.reason}`);
  if (request.notes) lines.push(`비고: ${request.notes}`);
  return lines.length ? lines.join("\n") : "지원 완료";
}

// 이전 저장 형식의 경로도 읽을 수 있도록 기존 storageKey를 우선 사용한다.
const runStorageKey = (session) =>
  session.storageKey ?? session.lectureName ?? session.lectureId;
const runLectureName = (session) => session.lectureName ?? session.lectureId;

export function createActivityLogStore(
  filePath,
  { lectureId = null, lectureName = null, onWriteError = () => {} } = {},
) {
  const startedAt = new Date().toISOString();
  const id = `${startedAt.replace(/[:.]/g, "-")}_${randomUUID()}`;
  const lecture = lectureName ?? lectureId ?? "default";
  if (!validLectureName(lecture)) throw new Error("Invalid lecture name");
  const storageKey = lecture.trim();
  const run = { id, startedAt, lectureId: storageKey, lectureName: storageKey };
  const runRoot = journalRunRoot(filePath);
  const runDirectory = runRoot && join(runRoot, storageKey, id);
  const journalPath = runDirectory && join(runDirectory, "activity.jsonl");
  const MAX_IN_MEMORY_LOGS = 50_000;
  let logs = [];
  let logHead = 0;
  const recordedIds = new Set();
  const compactLogs = () => {
    if (logHead > 0) {
      logs = logs.slice(logHead);
      logHead = 0;
    }
  };
  const pendingWrites = new Map();
  const pendingPath = (directory, entryId) =>
    join(
      directory,
      "activity-pending",
      createHash("sha256").update(entryId).digest("hex") + ".json",
    );
  const historicalCache = new Map();
  const sessionMetadataCache = new Map();
  let listRunsCacheKey = null;
  let listRunsCache = null;
  const occurredAtMsCache = new WeakMap();
  let sortedCurrent = null;
  const MAX_FILTER_CACHE_ENTRIES = 16;
  let filterCacheSource = null;
  const filterCache = new Map();
  let directoryEnsured = false;
  let lastFlushErrorAt = 0;
  let flushRetryDelayMs = 1_000;
  let nextFlushAttemptAt = 0;
  let pendingRetryTimer = null;
  let closed = false;

  function clearPendingRetry() {
    if (pendingRetryTimer) {
      clearTimeout(pendingRetryTimer);
      pendingRetryTimer = null;
    }
  }

  function schedulePendingRetry() {
    if (closed || !pendingWrites.size || pendingRetryTimer) return;
    const delayMs = Math.max(0, nextFlushAttemptAt - Date.now());
    pendingRetryTimer = setTimeout(() => {
      pendingRetryTimer = null;
      flushPending();
    }, delayMs);
    pendingRetryTimer.unref?.();
  }

  function occurredAtMs(log) {
    let timestamp = occurredAtMsCache.get(log);
    if (timestamp === undefined) {
      timestamp = Date.parse(log.occurredAt);
      occurredAtMsCache.set(log, timestamp);
    }
    return timestamp;
  }

  function readSessionMetadata(sessionFile) {
    const info = statSync(sessionFile);
    const version = `${info.size}:${info.mtimeMs}`;
    const cached = sessionMetadataCache.get(sessionFile);
    if (cached?.version === version) return cached.session;
    const session = JSON.parse(readFileSync(sessionFile, "utf8"));
    sessionMetadataCache.delete(sessionFile);
    sessionMetadataCache.set(sessionFile, { version, session });
    while (sessionMetadataCache.size > 128) {
      sessionMetadataCache.delete(sessionMetadataCache.keys().next().value);
    }
    return session;
  }

  function listDirectories(directory) {
    try {
      return readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  function ensureRunDirectory() {
    if (!runDirectory || directoryEnsured) return;
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    if (!existsSync(journalPath)) writeJsonRecords(journalPath, []);
    const sessionFile = join(runDirectory, "session.json");
    if (!existsSync(sessionFile)) {
      writeFileSync(sessionFile, JSON.stringify(run, null, 2), {
        flag: "wx",
        mode: 0o600,
      });
    }
    directoryEnsured = true;
  }

  function reportFlushError(error) {
    const now = Date.now();
    if (now - lastFlushErrorAt >= 30_000) {
      lastFlushErrorAt = now;
      onWriteError(error);
    }
    nextFlushAttemptAt = now + flushRetryDelayMs;
    flushRetryDelayMs = Math.min(30_000, flushRetryDelayMs * 2);
  }

  function flushPending({ force = false } = {}) {
    if (!pendingWrites.size) {
      clearPendingRetry();
      return;
    }
    if (!force && Date.now() < nextFlushAttemptAt) {
      schedulePendingRetry();
      return;
    }
    clearPendingRetry();
    for (const [entryId, pending] of pendingWrites) {
      try {
        ensureRunDirectory();
        const path = pendingPath(runDirectory, entryId);
        if (!pending.persisted) {
          writeAtomicJson(path, pending.log);
          pending.persisted = true;
        }
        if (pending.overwrite) {
          // 조회 시 deduplicateLogs()가 ID별 최신 레코드를 유지하므로 append-only로 기록한다.
          appendJsonRecord(journalPath, pending.log);
          pending.attempted = true;
        } else {
          // 재시도 시에만 파일을 읽어 이미 기록된 ID의 중복 추가를 방지한다.
          const alreadyRecorded =
            pending.attempted &&
            readJsonRecords(journalPath).some((item) => item.id === entryId);
          pending.attempted = true;
          if (!alreadyRecorded) {
            appendJsonRecord(journalPath, pending.log);
          }
        }
        rmSync(path, { force: true });
        pendingWrites.delete(entryId);
        flushRetryDelayMs = 1_000;
        nextFlushAttemptAt = 0;
        lastFlushErrorAt = 0;
      } catch (error) {
        directoryEnsured = false;
        reportFlushError(error);
        if (!force) break;
      }
    }
    if (pendingWrites.size) schedulePendingRetry();
  }

  function recoverPending(directory) {
    const pendingDirectory = join(directory, "activity-pending");
    const entries = listDirectories(pendingDirectory).filter(
      (entry) => entry.isFile() && /^[a-f0-9]{64}\.json$/.test(entry.name),
    );
    if (!entries.length) return;
    const target = join(directory, "activity.jsonl");
    const existing = readJsonRecords(target);
    const indexById = new Map(existing.map((item, idx) => [item.id, idx]));
    let overwritten = false;
    const appended = [];
    for (const entry of entries) {
      const path = join(pendingDirectory, entry.name);
      const log = JSON.parse(readFileSync(path, "utf8"));
      if (!Object.hasOwn(EVENT_LABELS, log.type) || typeof log.id !== "string")
        throw Error("Invalid pending activity record");
      const existingIndex = indexById.get(log.id);
      if (existingIndex !== undefined) {
        existing[existingIndex] = log;
        overwritten = true;
      } else {
        indexById.set(log.id, existing.length);
        existing.push(log);
        appended.push(log);
      }
      rmSync(path, { force: true });
    }
    if (overwritten) {
      writeJsonRecords(target, existing);
    } else {
      for (const log of appended) appendJsonRecord(target, log);
    }
  }

  ensureRunDirectory();
  // 같은 강의의 이전 실행에서 영속화된 미완료 기록을 복구한다.
  if (runDirectory) {
    for (const entry of listDirectories(join(runRoot, storageKey))) {
      if (!entry.isDirectory() || entry.name === run.id) continue;
      try {
        recoverPending(join(runRoot, storageKey, entry.name));
      } catch (error) {
        onWriteError(error);
      }
    }
  }

  // 활동 로그에는 허용된 업무 이벤트만 기록한다.
  function record(entry, { overwrite = false } = {}) {
    if (!Object.hasOwn(EVENT_LABELS, entry.type)) return;
    const log = normalizeLog(entry);
    const exists = recordedIds.has(log.id);
    if (exists && !overwrite) return;
    if (exists && overwrite) {
      let found = false;
      for (let i = logHead; i < logs.length; i += 1) {
        if (logs[i].id === log.id) {
          logs[i] = log;
          found = true;
          break;
        }
      }
      if (!found) logs.push(log);
      sortedCurrent = null;
    } else {
      let evictedEntry = false;
      logs.push(log);
      recordedIds.add(log.id);
      if (logs.length - logHead > MAX_IN_MEMORY_LOGS) {
        const evicted = logs[logHead];
        logs[logHead] = undefined;
        logHead += 1;
        evictedEntry = true;
        if (evicted) recordedIds.delete(evicted.id);
        if (logHead >= 1024 && logHead * 2 >= logs.length) compactLogs();
      }
      if (sortedCurrent) {
        if (
          !evictedEntry &&
          (sortedCurrent.length === 0 ||
            log.occurredAt.localeCompare(sortedCurrent[0].occurredAt) > 0)
        ) {
          sortedCurrent.unshift(log);
        } else {
          sortedCurrent = null;
        }
      }
    }
    if (journalPath) {
      // 정상 경로에서는 임시 파일 이중 fsync 없이 저널에 직접 기록하고,
      // 쓰기 실패 시에만 activity-pending에 영속화해 다음 주기에 재시도한다.
      if (!pendingWrites.size) {
        try {
          ensureRunDirectory();
          appendJsonRecord(journalPath, log, { flush: false });
          filterCacheSource = null;
          filterCache.clear();
          return;
        } catch {
          directoryEnsured = false;
        }
      }
      const pending = { log, persisted: false, attempted: false, overwrite };
      pendingWrites.set(log.id, pending);
      try {
        ensureRunDirectory();
        writeAtomicJson(pendingPath(runDirectory, log.id), log);
        pending.persisted = true;
      } catch (error) {
        directoryEnsured = false;
        onWriteError(error);
      }
      flushPending({ force: true });
    }
    filterCacheSource = null;
    filterCache.clear();
  }

  function recordConnection(student, type, detail = "") {
    record({
      id: randomUUID(),
      type,
      seatId: student.seatId,
      seatNumber: student.seatNumber,
      occurredAt: new Date().toISOString(),
      detail,
    });
  }

  // 통합 저장소가 아닌 실행에서도 과거 설문 집계용 최종 좌석 배치를 보존한다.
  function saveSurveySeatLayout(layout) {
    if (!runDirectory) return;
    try {
      writeAtomicJson(join(runDirectory, "survey-seat-layout.json"), layout);
    } catch (error) {
      onWriteError(error);
    }
  }

  function surveySeatRoster(runId, knownRuns = []) {
    const selected = knownRuns.find((entry) => entry.id === runId);
    if (!runRoot || !selected) return null;
    const directory = join(runRoot, runStorageKey(selected), selected.id);
    for (const name of ["survey-seat-layout.json", "seat-layout.json"]) {
      try {
        const layout = JSON.parse(readFileSync(join(directory, name), "utf8"));
        if (Array.isArray(layout.seatPositions))
          return layout.seatPositions.map(({ id, seatNumber }) => ({
            seatId: id,
            seatNumber,
          }));
      } catch {
        // 과거 배치 파일이 없거나 손상되었다면 접속 기록으로 추정하지 않는다.
      }
    }
    return null;
  }

  function recordQuestion(question, { attachmentPath = null } = {}) {
    const resolvedAttachmentPath =
      attachmentPath ??
      (typeof question.attachmentPath === "string"
        ? question.attachmentPath
        : null);
    record({
      id: `question:${question.id}`,
      type: "student_question",
      seatId: question.seatId,
      seatNumber: question.seatNumber,
      occurredAt: question.askedAt,
      detail: question.text,
      ...(question.attached
        ? {
            attached: true,
            attachmentId: question.id,
            ...(resolvedAttachmentPath
              ? { attachmentPath: resolvedAttachmentPath }
              : {}),
          }
        : {}),
    });
  }

  function recordAnalysis(student, analysis) {
    const errorType = analysis.errorType ?? "unknown";
    const estimatedCause = analysis.estimatedCause ?? "원인 추정 불가";
    const solution = analysis.solution ?? "";
    record({
      id: `analysis:${analysis.analysisId}`,
      type: "error_analysis",
      seatId: student.seatId,
      seatNumber: student.seatNumber,
      occurredAt: analysis.analyzedAt,
      detail: [
        `오류 유형: ${errorType}`,
        `추정 오류 원인: ${estimatedCause}`,
        solution ? `해결 방법: ${solution}` : null,
      ]
        .filter(Boolean)
        .join("\n"),
      analysis: {
        model: analysis.model,
        errorType,
        estimatedCause: analysis.estimatedCause ?? null,
        solution: analysis.solution ?? null,
        validationStatus: analysis.validationStatus ?? null,
        evidence: analysis.evidence ?? [],
        cumulativeEstimatedInputTokens:
          analysis.cumulativeEstimatedInputTokens ?? null,
        snapshotId: analysis.snapshotId,
        ...(analysis.trigger ? { trigger: analysis.trigger } : {}),
        ...(analysis.helpRequestId
          ? { helpRequestId: analysis.helpRequestId }
          : {}),
      },
    });
  }

  function recordHelpCapture(request, { attachmentPath = null } = {}) {
    if (!request?.attached) return;
    const errorType =
      typeof request.errorType === "string" ? request.errorType.trim() : "";
    const captureNote =
      typeof request.captureNote === "string" ? request.captureNote.trim() : "";
    const hasLabel = Boolean(errorType || captureNote);
    const resolvedAttachmentPath =
      attachmentPath ??
      (typeof request.attachmentPath === "string"
        ? request.attachmentPath
        : null);
    const lines = [];
    if (errorType) lines.push(`오류 유형: ${errorType}`);
    if (captureNote) lines.push(`비고: ${captureNote}`);
    record(
      {
        id: `help_capture:${request.id}`,
        type: "help_capture",
        seatId: request.seatId,
        seatNumber: request.seatNumber,
        occurredAt:
          request.labelUpdatedAt ??
          request.labeledAt ??
          request.requestedAt ??
          new Date().toISOString(),
        helpRequestId: request.id,
        attached: true,
        attachmentId: request.id,
        ...(resolvedAttachmentPath
          ? { attachmentPath: resolvedAttachmentPath }
          : {}),
        detail: lines.length
          ? lines.join("\n")
          : "조교 호출 캡처 이미지가 첨부되었습니다.",
        ...(hasLabel
          ? {
              captureLabel: {
                errorType,
                captureNote,
                labeledAt: request.labeledAt ?? null,
                labelUpdatedAt: request.labelUpdatedAt ?? null,
              },
            }
          : {}),
      },
      { overwrite: true },
    );
  }

  function recordHelpCompleted(request) {
    if (!request || request.status !== "completed") return;
    record(
      {
        id: `help_completed:${request.id}`,
        type: "help_completed",
        seatId: request.seatId,
        seatNumber: request.seatNumber,
        occurredAt:
          request.completedAt ??
          request.recordUpdatedAt ??
          new Date().toISOString(),
        helpRequestId: request.id,
        detail: formatHelpCompletedDetail(request),
        supportRecord: {
          errorRelated: request.errorRelated ?? null,
          reason: request.reason ?? "",
          notes: request.notes ?? "",
          completedAt: request.completedAt ?? null,
          recordUpdatedAt: request.recordUpdatedAt ?? null,
        },
      },
      { overwrite: true },
    );
  }

  function computeRunsCacheKey() {
    try {
      const rootMtime = statSync(runRoot).mtimeMs;
      const lectureEntries = listDirectories(runRoot)
        .filter((entry) => entry.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
      const parts = [String(rootMtime)];
      for (const entry of lectureEntries) {
        try {
          parts.push(
            `${entry.name}:${statSync(join(runRoot, entry.name)).mtimeMs}`,
          );
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
      return parts.join("|");
    } catch (error) {
      if (error.code === "ENOENT") return "ENOENT";
      throw error;
    }
  }

  function listRuns() {
    if (!runRoot) return [run];
    const cacheKey = computeRunsCacheKey();
    if (listRunsCache && listRunsCacheKey === cacheKey) {
      return listRunsCache.slice();
    }
    const sessions = [run];
    for (const lectureEntry of listDirectories(runRoot)) {
      if (!lectureEntry.isDirectory()) continue;
      const lectureDirectory = join(runRoot, lectureEntry.name);
      for (const runEntry of listDirectories(lectureDirectory)) {
        if (!runEntry.isDirectory()) continue;
        const directory = join(lectureDirectory, runEntry.name);
        const sessionFile = join(directory, "session.json");
        if (
          !existsSync(sessionFile) ||
          (!existsSync(join(directory, "activity.jsonl")) &&
            !existsSync(join(directory, "activity.json")))
        )
          continue;
        if (runEntry.name === run.id && lectureEntry.name === storageKey)
          continue;
        try {
          const session = readSessionMetadata(sessionFile);
          if (
            session.id === runEntry.name &&
            runStorageKey(session) === lectureEntry.name
          )
            sessions.push(session);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }
    }
    const sorted = sessions.sort((first, second) =>
      second.startedAt.localeCompare(first.startedAt),
    );
    listRunsCacheKey = cacheKey;
    listRunsCache = sorted;
    return sorted.slice();
  }

  function selectedRun(params) {
    const lectureNameFilter = params.get("lectureName");
    const legacyLectureId = params.get("lectureId");
    const runId = params.get("runId") || run.id;
    const matches = (item) =>
      item.id === runId &&
      (!lectureNameFilter || runLectureName(item) === lectureNameFilter) &&
      (!legacyLectureId || item.lectureId === legacyLectureId);
    const selected = matches(run) ? run : listRuns().find(matches);
    if (!selected)
      throw new RequestBodyError(
        "INVALID_LOG_FILTERS",
        "Unknown lecture or run",
      );
    return selected;
  }

  function getRunDirectory(runId, lectureName = null) {
    if (!runRoot) return null;
    if (!runId || runId === run.id) return runDirectory;
    const params = new URLSearchParams({ runId });
    if (lectureName) params.set("lectureName", lectureName);
    try {
      const selected = selectedRun(params);
      if (selected.id === run.id) return runDirectory;
      return join(runRoot, runStorageKey(selected), selected.id);
    } catch {
      return null;
    }
  }

  const sortLogs = (entries) =>
    [...entries].sort(
      (first, second) =>
        second.occurredAt.localeCompare(first.occurredAt) ||
        first.id.localeCompare(second.id),
    );

  function sortedSnapshot(selected = run) {
    if (selected.id === run.id) {
      if (!sortedCurrent) {
        compactLogs();
        sortedCurrent = sortLogs(logs);
      }
      return sortedCurrent;
    }
    const directory =
      runRoot && join(runRoot, runStorageKey(selected), selected.id);
    const path = existsSync(join(directory, "activity.jsonl"))
      ? join(directory, "activity.jsonl")
      : join(directory, "activity.json");
    if (!existsSync(path)) return [];
    const info = statSync(path);
    const version = `${info.size}:${info.mtimeMs}`;
    const cached = historicalCache.get(path);
    if (cached?.version === version) return cached.entries;
    const entries = sortLogs(deduplicateLogs(readJsonRecords(path)));
    // 최근 조회한 실행만 캐싱해 반복적인 정렬 및 디스크 읽기를 줄인다.
    historicalCache.delete(path);
    historicalCache.set(path, { version, entries });
    while (historicalCache.size > 3)
      historicalCache.delete(historicalCache.keys().next().value);
    return entries;
  }

  function snapshot(selected = run) {
    return sortedSnapshot(selected).slice();
  }

  function filter(params, selected = selectedRun(params)) {
    const type = params.get("type") || "all";
    const level = params.get("level") || "all";
    const seat = params.get("seat") || "";
    const from = params.get("from");
    const to = params.get("to");
    const fromTime = from ? Date.parse(from) : -Infinity;
    const toTime = to ? Date.parse(to) : Infinity;
    if (
      (type !== "all" && !Object.hasOwn(EVENT_LABELS, type)) ||
      !["all", "info", "warn"].includes(level) ||
      (seat && !/^[1-9]\d{0,8}$/.test(seat)) ||
      Number.isNaN(fromTime) ||
      Number.isNaN(toTime) ||
      fromTime >= toTime
    ) {
      throw new RequestBodyError("INVALID_LOG_FILTERS", "Invalid log filters");
    }
    const source = sortedSnapshot(selected);
    const key = JSON.stringify([type, level, seat, from, to]);
    if (filterCacheSource !== source) {
      filterCacheSource = source;
      filterCache.clear();
    } else if (filterCache.has(key)) {
      const cached = filterCache.get(key);
      filterCache.delete(key);
      filterCache.set(key, cached);
      return cached;
    }
    const entries = source.filter((log) => {
      const time = occurredAtMs(log);
      return (
        (type === "all" || log.type === type) &&
        (level === "all" || log.level === level) &&
        (!seat || Number(seat) === log.seatNumber) &&
        time >= fromTime &&
        time < toTime
      );
    });
    if (filterCache.size >= MAX_FILTER_CACHE_ENTRIES) {
      filterCache.delete(filterCache.keys().next().value);
    }
    filterCache.set(key, entries);
    return entries;
  }

  function query(params) {
    const page = Number(params.get("page") || 1);
    const pageSize = Number(params.get("pageSize") || 30);
    if (
      !Number.isSafeInteger(page) ||
      page < 1 ||
      ![15, 30, 50, 100].includes(pageSize)
    )
      throw new RequestBodyError("INVALID_PAGINATION", "Invalid pagination");
    const selected = selectedRun(params);
    const logs = filter(params, selected);
    const summary = {
      total: logs.length,
      connected: 0,
      disconnected: 0,
      analysis: 0,
      questions: 0,
      helpCaptures: 0,
      helpCompleted: 0,
      warnings: 0,
    };
    for (const log of logs) {
      if (log.type === "student_connected") summary.connected++;
      else if (log.type === "student_disconnected") summary.disconnected++;
      else if (log.type === "error_analysis") summary.analysis++;
      else if (log.type === "student_question") summary.questions++;
      else if (log.type === "help_capture") summary.helpCaptures++;
      else if (log.type === "help_completed") summary.helpCompleted++;
      if (log.level === "warn") summary.warnings++;
    }
    const totalPages = Math.max(1, Math.ceil(logs.length / pageSize));
    const currentPage = Math.min(page, totalPages);
    return {
      run: selected,
      items: logs.slice((currentPage - 1) * pageSize, currentPage * pageSize),
      summary,
      page: currentPage,
      pageSize,
      totalPages,
    };
  }

  function exportJsonlChunks(params) {
    // 헤더 전송 전에 필터를 검증하고 레코드별로 직렬화한다.
    const records = filter(params);
    return (function* () {
      for (const log of records) yield `${JSON.stringify(log)}\n`;
    })();
  }

  return {
    run,
    runRoot,
    runDirectory,
    storageKey,
    recordConnection,
    saveSurveySeatLayout,
    surveySeatRoster,
    flushPending,
    close() {
      closed = true;
      clearPendingRetry();
    },
    recordQuestion,
    recordAnalysis,
    recordHelpCapture,
    recordHelpCompleted,
    listRuns,
    selectedRun,
    getRunDirectory,
    snapshot,
    query,
    exportJsonlChunks,
  };
}
