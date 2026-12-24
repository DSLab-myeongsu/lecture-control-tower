import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import { writeAtomicJson } from "../storage/atomicFile.js";
import {
  appendJsonRecord,
  readJsonRecords,
  writeJsonRecords,
} from "../logging/jsonJournal.js";

const LOCK_TIMEOUT_MS = 5000;
const STALE_LOCK_MS = 10000;
const WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  Atomics.wait(WAIT_ARRAY, 0, 0, ms);
}

export function surveyStorePaths(databasePath) {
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
  while (true) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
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
      sleepMs(10);
    }
  }
  try {
    return callback();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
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

export function openSurveyStore(databasePath) {
  const paths = surveyStorePaths(databasePath);
  mkdirSync(dirname(paths.base), { recursive: true, mode: 0o700 });

  function readRows(table) {
    return readJsonRecords(tableFile(paths, table));
  }

  function evaluationIsOpen(slug) {
    const meta = readMeta(paths.metaFile);
    return !Object.hasOwn(meta.evaluationIntake, slug)
      ? true
      : Boolean(meta.evaluationIntake[slug]);
  }

  function currentSurveyRound(slug) {
    const meta = readMeta(paths.metaFile);
    return Object.hasOwn(meta.surveyRounds, slug)
      ? parseRound(meta.surveyRounds[slug])
      : 1n;
  }

  function hasSubmission(table, courseSlug, submissionId) {
    return readRows(table).some(
      (row) => row.course === courseSlug && row.submissionId === submissionId,
    );
  }

  function saveSubmission(
    table,
    { submissionId, courseSlug, submittedAt, answers, surveyRound = 1n },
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
    appendJsonRecord(tableFile(paths, table), record);
  }

  function responseRows(table, course, { day = null, surveyRound = null } = {}) {
    const targetRound = surveyRound !== null ? parseRound(surveyRound) : null;
    const filtered = readRows(table).filter((row) => {
      if (row.course !== course.slug) return false;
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

  function countsByCourse(table, { day = null, activeRoundsOnly = false } = {}) {
    const meta = activeRoundsOnly ? readMeta(paths.metaFile) : null;
    const counts = {};
    for (const row of readRows(table)) {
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

  function evaluationDays(courseSlug) {
    const days = new Set();
    for (const row of readRows("evaluations")) {
      if (row.course === courseSlug && typeof row.submittedAt === "string") {
        const day = row.submittedAt.slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(day)) days.add(day);
      }
    }
    return days;
  }

  function countResponses(courseSlug, surveyRound) {
    const targetRound = parseRound(surveyRound);
    let count = 0;
    for (const row of readRows("responses")) {
      if (
        row.course === courseSlug &&
        parseRound(row.surveyRound) === targetRound
      ) {
        count++;
      }
    }
    return count;
  }

  function resetCourseSurvey(courseSlug, activeRound) {
    const targetRound = parseRound(activeRound);
    const remaining = readRows("responses").filter(
      (row) =>
        !(
          row.course === courseSlug &&
          parseRound(row.surveyRound) === targetRound
        ),
    );
    writeJsonRecords(paths.responsesFile, remaining);
    const meta = readMeta(paths.metaFile);
    meta.surveyRounds[courseSlug] = String(targetRound + 1n);
    writeAtomicJson(paths.metaFile, meta);
  }

  function setEvaluationIntake(courseSlug, isOpen) {
    const meta = readMeta(paths.metaFile);
    meta.evaluationIntake[courseSlug] = Boolean(isOpen);
    writeAtomicJson(paths.metaFile, meta);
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
    evaluationDays,
    countResponses,
    resetCourseSurvey,
    setEvaluationIntake,
    close: () => {},
  };
}
