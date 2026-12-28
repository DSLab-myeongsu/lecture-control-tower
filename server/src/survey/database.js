import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomicJson } from "../storage/atomicFile.js";
import { appendJsonRecord, readJsonRecords } from "../logging/jsonJournal.js";

const LOCK_TIMEOUT_MS = 5000;
const STALE_LOCK_MS = 10000;
const WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  Atomics.wait(WAIT_ARRAY, 0, 0, ms);
}

function surveyStorePaths(databasePath) {
  const base = databasePath.replace(/\.(?:jsonl|sqlite3?|db)$/i, "");
  return {
    base,
    responsesFile: `${base}.responses.jsonl`,
    evaluationsFile: `${base}.evaluations.jsonl`,
    metaFile: `${base}.meta.json`,
    lockDir: `${base}.lock`,
  };
}

function readMeta(metaFile) {
  try {
    const parsed = JSON.parse(readFileSync(metaFile, "utf8"));
    return {
      surveyRounds:
        parsed?.surveyRounds && typeof parsed.surveyRounds === "object"
          ? parsed.surveyRounds
          : {},
      evaluationIntake:
        parsed?.evaluationIntake && typeof parsed.evaluationIntake === "object"
          ? parsed.evaluationIntake
          : {},
    };
  } catch (error) {
    if (error.code === "ENOENT")
      return { surveyRounds: {}, evaluationIntake: {} };
    throw error;
  }
}

function withStoreLock(lockDir, callback) {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const ownerToken = `${process.pid}:${randomUUID()}`;
  const ownerFile = join(lockDir, "owner");
  let waitMs = 10;
  while (true) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(ownerFile, ownerToken, { mode: 0o600 });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > STALE_LOCK_MS) {
          rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(new Error("Survey store lock timed out"), {
          code: "SURVEY_LOCK_TIMEOUT",
        });
      }
      sleepMs(waitMs);
      waitMs = Math.min(waitMs * 2, 50);
    }
  }
  try {
    return callback();
  } finally {
    try {
      if (readFileSync(ownerFile, "utf8") === ownerToken) {
        rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {
      /* 이미 다른 워커가 만료된 락을 회수한 경우 새 락을 건드리지 않는다. */
    }
  }
}

function tableFile(paths, table) {
  if (table === "responses") return paths.responsesFile;
  if (table === "evaluations") return paths.evaluationsFile;
  throw new Error("Invalid survey table");
}

function parseRound(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1)
    return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = BigInt(value);
    if (parsed >= 1n) return parsed;
  }
  return 1n;
}

function fileSignature(filePath) {
  try {
    const stats = statSync(filePath);
    return `${stats.size}:${stats.mtimeMs}`;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function openSurveyStore(databasePath) {
  const paths = surveyStorePaths(databasePath);
  mkdirSync(dirname(paths.base), { recursive: true, mode: 0o700 });
  // 파일 크기와 수정 시각 기반 캐시로 외부 프로세스(report) 변경도 즉시 반영한다.
  const rowsCache = new Map();
  let metaCache = { signature: undefined, value: null };

  function readCachedMeta() {
    const signature = fileSignature(paths.metaFile);
    if (metaCache.value && metaCache.signature === signature) {
      return {
        surveyRounds: { ...metaCache.value.surveyRounds },
        evaluationIntake: { ...metaCache.value.evaluationIntake },
      };
    }
    const value = readMeta(paths.metaFile);
    metaCache = { signature, value };
    return {
      surveyRounds: { ...value.surveyRounds },
      evaluationIntake: { ...value.evaluationIntake },
    };
  }

  function invalidateRowsCache(table) {
    rowsCache.delete(table);
  }

  function invalidateMetaCache() {
    metaCache = { signature: undefined, value: null };
  }

  function readRows(table) {
    const filePath = tableFile(paths, table);
    const signature = fileSignature(filePath);
    const cached = rowsCache.get(table);
    if (cached && cached.signature === signature) return cached.rows;
    const rows = readJsonRecords(filePath);
    rowsCache.set(table, { signature, rows });
    return rows;
  }

  function evaluationIsOpen(slug) {
    const meta = readCachedMeta();
    return !Object.hasOwn(meta.evaluationIntake, slug)
      ? true
      : Boolean(meta.evaluationIntake[slug]);
  }

  function currentSurveyRound(slug) {
    const meta = readCachedMeta();
    return Object.hasOwn(meta.surveyRounds, slug)
      ? parseRound(meta.surveyRounds[slug])
      : 1n;
  }

  function hasSubmission(table, courseSlug, submissionId, runId = undefined) {
    return readRows(table).some(
      (row) =>
        row.course === courseSlug &&
        row.submissionId === submissionId &&
        (runId === undefined || (row.runId ?? null) === runId),
    );
  }

  function saveSubmission(
    table,
    {
      submissionId,
      courseSlug,
      submittedAt,
      answers,
      surveyRound = 1n,
      run = null,
    },
  ) {
    const record =
      table === "evaluations"
        ? {
            submissionId,
            course: courseSlug,
            submittedAt,
            answers,
          }
        : {
            submissionId,
            course: courseSlug,
            submittedAt,
            surveyRound: String(surveyRound),
            answers,
          };
    if (run)
      Object.assign(record, {
        runId: run.id,
        runStartedAt: run.startedAt,
        runLectureName: run.lectureName,
      });
    appendJsonRecord(tableFile(paths, table), record);
    invalidateRowsCache(table);
  }

  function responseRows(
    table,
    course,
    { day = null, surveyRound = null, runId = undefined } = {},
  ) {
    const targetRound = surveyRound !== null ? parseRound(surveyRound) : null;
    const filtered = readRows(table).filter((row) => {
      if (row.course !== course.slug) return false;
      if (runId !== undefined && (row.runId ?? null) !== runId) return false;
      if (day && String(row.submittedAt || "").slice(0, 10) !== day)
        return false;
      if (targetRound !== null && parseRound(row.surveyRound) !== targetRound)
        return false;
      return true;
    });
    filtered.sort((first, second) =>
      String(first.submittedAt || "").localeCompare(
        String(second.submittedAt || ""),
      ),
    );
    return filtered.map((row) => [row.submittedAt, row.answers ?? {}]);
  }

  function countsByCourse(
    table,
    { day = null, activeRoundsOnly = false, runId = undefined } = {},
  ) {
    const meta = activeRoundsOnly ? readCachedMeta() : null;
    const counts = {};
    for (const row of readRows(table)) {
      if (runId !== undefined && (row.runId ?? null) !== runId) continue;
      if (day && String(row.submittedAt || "").slice(0, 10) !== day) continue;
      if (activeRoundsOnly) {
        const activeRound = Object.hasOwn(meta.surveyRounds, row.course)
          ? parseRound(meta.surveyRounds[row.course])
          : 1n;
        if (parseRound(row.surveyRound) !== activeRound) continue;
      }
      counts[row.course] = (counts[row.course] ?? 0) + 1;
    }
    return counts;
  }

  // 기존 실행 로그가 정리되어도 응답 자체의 실행 메타데이터로 조회할 수 있다.
  function surveyRuns() {
    const runs = new Map();
    for (const table of ["responses", "evaluations"]) {
      for (const row of readRows(table)) {
        if (!row.runId) {
          runs.set("legacy", {
            id: "legacy",
            startedAt: null,
            lectureName: "실행 정보 없는 기존 응답",
          });
        } else if (!runs.has(row.runId)) {
          runs.set(row.runId, {
            id: row.runId,
            startedAt: row.runStartedAt ?? row.submittedAt,
            lectureName: row.runLectureName ?? row.course,
          });
        }
      }
    }
    return [...runs.values()];
  }

  function setEvaluationIntake(courseSlug, isOpen) {
    const meta = readCachedMeta();
    meta.evaluationIntake[courseSlug] = Boolean(isOpen);
    writeAtomicJson(paths.metaFile, meta);
    invalidateMetaCache();
  }

  return {
    paths,
    withLock: (callback) => withStoreLock(paths.lockDir, callback),
    evaluationIsOpen,
    currentSurveyRound,
    hasSubmission,
    saveSubmission,
    responseRows,
    countsByCourse,
    surveyRuns,
    setEvaluationIntake,
    close: () => {
      rowsCache.clear();
      invalidateMetaCache();
    },
  };
}
