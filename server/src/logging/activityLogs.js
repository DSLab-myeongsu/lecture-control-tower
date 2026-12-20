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
};

function normalizeLog({ studentName, clientId, ...log }) {
  const timeout =
    log.type === "student_disconnected" &&
    log.detail?.includes("응답 시간 초과");
  return {
    ...log,
    seatNumber: log.seatNumber ?? Number(log.seatId.slice(5)),
    level: timeout ? "warn" : "info",
    source:
      log.type === "error_analysis"
        ? "analysis"
        : log.type === "student_question"
          ? "question"
          : "connection",
  };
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
  const logs = [];
  const recordedIds = new Set();
  const pendingWrites = new Map();
  const pendingPath = (directory, entryId) =>
<<<<<<< HEAD
    join(
      directory,
      "activity-pending",
      createHash("sha256").update(entryId).digest("hex") + ".json",
    );
=======
    join(directory, "activity-pending", createHash("sha256").update(entryId).digest("hex") + ".json");
>>>>>>> 279184e (fix: AI 오류 원인 분석 영역 중복 생성 문제 해결)
  const historicalCache = new Map();
  let sortedCurrent = null;

  function flushPending() {
    for (const [id, pending] of pendingWrites) {
      try {
        ensureRunDirectory();
        const path = pendingPath(runDirectory, id);
        if (!pending.persisted) {
          writeAtomicJson(path, pending.log);
          pending.persisted = true;
        }
        // 응답 유실 또는 부분 쓰기 후 재시도 시 이미 기록된 ID는 다시 추가하지 않는다.
        if (
          !pending.attempted ||
          !readJsonRecords(journalPath).some((item) => item.id === id)
        ) {
          pending.attempted = true;
          appendJsonRecord(journalPath, pending.log);
        }
        rmSync(path, { force: true });
        pendingWrites.delete(id);
      } catch (error) {
        onWriteError(error);
        break;
      }
    }
  }

  function recoverPending(directory) {
    const pendingDirectory = join(directory, "activity-pending");
<<<<<<< HEAD
    const entries = listDirectories(pendingDirectory).filter(
      (entry) => entry.isFile() && /^[a-f0-9]{64}\.json$/.test(entry.name),
    );
=======
    const entries = listDirectories(pendingDirectory).filter((entry) => entry.isFile() && /^[a-f0-9]{64}\.json$/.test(entry.name));
>>>>>>> 279184e (fix: AI 오류 원인 분석 영역 중복 생성 문제 해결)
    if (!entries.length) return;
    const target = join(directory, "activity.jsonl");
    const ids = new Set(readJsonRecords(target).map((item) => item.id));
    for (const entry of entries) {
      const path = join(pendingDirectory, entry.name);
      const log = JSON.parse(readFileSync(path, "utf8"));
<<<<<<< HEAD
      if (!Object.hasOwn(EVENT_LABELS, log.type) || typeof log.id !== "string")
        throw Error("Invalid pending activity record");
=======
      if (!Object.hasOwn(EVENT_LABELS, log.type) || typeof log.id !== "string") throw Error("Invalid pending activity record");
>>>>>>> 279184e (fix: AI 오류 원인 분석 영역 중복 생성 문제 해결)
      if (!ids.has(log.id)) {
        appendJsonRecord(target, log);
        ids.add(log.id);
      }
      rmSync(path, { force: true });
    }
  }

  function ensureRunDirectory() {
    if (!runDirectory) return;
    mkdirSync(runDirectory, { recursive: true, mode: 0o700 });
    if (!existsSync(journalPath)) writeJsonRecords(journalPath, []);
    if (!existsSync(join(runDirectory, "session.json")))
      writeFileSync(
        join(runDirectory, "session.json"),
        JSON.stringify(run, null, 2),
        { flag: "wx", mode: 0o600 },
      );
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

  // 활동 로그에는 네 가지 업무 이벤트만 기록한다.
  function record(entry) {
    if (!Object.hasOwn(EVENT_LABELS, entry.type)) return;
    const log = normalizeLog(entry);
    if (recordedIds.has(log.id)) return;
    if (journalPath) {
      // 업무 이벤트는 유지하면서 디스크 쓰기 실패는 다음 주기에 재시도한다.
      const pending = { log, persisted: false, attempted: false };
      pendingWrites.set(log.id, pending);
      try {
        ensureRunDirectory();
        writeAtomicJson(pendingPath(runDirectory, log.id), log);
        pending.persisted = true;
      } catch (error) {
        onWriteError(error);
      }
      flushPending();
    }
    logs.push(log);
    sortedCurrent = null;
    recordedIds.add(log.id);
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

  function recordQuestion(question) {
    record({
      id: `question:${question.id}`,
      type: "student_question",
      seatId: question.seatId,
      seatNumber: question.seatNumber,
      occurredAt: question.askedAt,
      detail: question.text,
    });
  }

  function recordAnalysis(student, analysis) {
    record({
      id: `analysis:${analysis.analysisId}`,
      type: "error_analysis",
      seatId: student.seatId,
      seatNumber: student.seatNumber,
      occurredAt: analysis.analyzedAt,
      detail: [
        analysis.estimatedCause ?? "원인 추정 불가",
        analysis.reasoning,
        ...(analysis.additionalData ?? []),
      ]
        .filter(Boolean)
        .join("\n"),
      analysis: {
        model: analysis.model,
        estimatedCause: analysis.estimatedCause,
        reasoning: analysis.reasoning,
        additionalData: analysis.additionalData,
        validationStatus: analysis.validationStatus ?? null,
        evidence: analysis.evidence ?? [],
        cumulativeEstimatedInputTokens:
          analysis.cumulativeEstimatedInputTokens ?? null,
        snapshotId: analysis.snapshotId,
      },
    });
  }

  function listDirectories(directory) {
    try {
      return readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  }

  function listRuns() {
    if (!runRoot) return [run];
    const sessions = [run];
    for (const lectureEntry of listDirectories(runRoot)) {
      if (!lectureEntry.isDirectory()) continue;
      const lectureDirectory = join(runRoot, lectureEntry.name);
      for (const runEntry of listDirectories(lectureDirectory)) {
        if (!runEntry.isDirectory()) continue;
        const directory = join(lectureDirectory, runEntry.name);
        if (
          !existsSync(join(directory, "session.json")) ||
          (!existsSync(join(directory, "activity.jsonl")) &&
            !existsSync(join(directory, "activity.json")))
        )
          continue;
        if (runEntry.name === run.id && lectureEntry.name === storageKey)
          continue;
        try {
          const session = JSON.parse(
            readFileSync(join(directory, "session.json"), "utf8"),
          );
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
    return sessions.sort((first, second) =>
      second.startedAt.localeCompare(first.startedAt),
    );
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

<<<<<<< HEAD
  const sortLogs = (entries) =>
    [...entries].sort(
      (first, second) =>
        second.occurredAt.localeCompare(first.occurredAt) ||
        first.id.localeCompare(second.id),
    );

  function snapshot(selected = run) {
    if (selected.id === run.id)
      return (sortedCurrent ??= sortLogs(logs)).slice();
    const directory =
      runRoot && join(runRoot, runStorageKey(selected), selected.id);
=======
  const sortLogs = (entries) => [...entries].sort(
    (first, second) =>
      second.occurredAt.localeCompare(first.occurredAt) ||
      first.id.localeCompare(second.id),
  );

  function snapshot(selected = run) {
    if (selected.id === run.id) return (sortedCurrent ??= sortLogs(logs)).slice();
    const directory = runRoot && join(runRoot, runStorageKey(selected), selected.id);
>>>>>>> 279184e (fix: AI 오류 원인 분석 영역 중복 생성 문제 해결)
    const path = existsSync(join(directory, "activity.jsonl"))
      ? join(directory, "activity.jsonl")
      : join(directory, "activity.json");
    if (!existsSync(path)) return [];
    const info = statSync(path);
    const version = info.size + ":" + info.mtimeMs;
    const cached = historicalCache.get(path);
    if (cached?.version === version) return cached.entries.slice();
    const entries = sortLogs(readJsonRecords(path));
    // 최근 조회한 실행만 캐싱해 반복적인 정렬 및 디스크 읽기를 줄인다.
    historicalCache.delete(path);
    historicalCache.set(path, { version, entries });
<<<<<<< HEAD
    while (historicalCache.size > 3)
      historicalCache.delete(historicalCache.keys().next().value);
=======
    while (historicalCache.size > 3) historicalCache.delete(historicalCache.keys().next().value);
>>>>>>> 279184e (fix: AI 오류 원인 분석 영역 중복 생성 문제 해결)
    return entries.slice();
  }

  function filter(params, selected = selectedRun(params)) {
    const type = params.get("type") || "all";
    const level = params.get("level") || "all";
    const search = (params.get("search") || "").trim().toLowerCase();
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
      fromTime >= toTime ||
      search.length > 300
    ) {
      throw new RequestBodyError("INVALID_LOG_FILTERS", "Invalid log filters");
    }
    return snapshot(selected).filter((log) => {
      const time = Date.parse(log.occurredAt);
      return (
        (type === "all" || log.type === type) &&
        (level === "all" || log.level === level) &&
        (!seat || Number(seat) === log.seatNumber) &&
        time >= fromTime &&
        time < toTime &&
        [
          String(log.seatNumber),
          log.seatId,
          log.detail,
          EVENT_LABELS[log.type],
          log.id,
          log.helpRequestId,
        ].some((value) =>
          String(value ?? "")
            .toLowerCase()
            .includes(search),
        )
      );
    });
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
      warnings: 0,
    };
    for (const log of logs) {
      if (log.type === "student_connected") summary.connected++;
      else if (log.type === "student_disconnected") summary.disconnected++;
      else if (log.type === "error_analysis") summary.analysis++;
      else if (log.type === "student_question") summary.questions++;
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

  function exportJsonl(params) {
    return filter(params)
      .map((log) => JSON.stringify(log) + "\n")
      .join("");
  }

  return {
    run,
    runRoot,
    runDirectory,
    storageKey,
    recordConnection,
    flushPending,
    recordQuestion,
    recordAnalysis,
    listRuns,
    selectedRun,
    // 이전 호출 이벤트는 중복 기록하지 않고 처리 완료만 확인한다.
    recordHelp: () => {},
    snapshot,
    query,
    exportJsonl,
  };
}
