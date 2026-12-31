import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomicJson } from "../storage/atomicFile.js";
import {
  appendJsonRecord,
  parseJsonLines,
  readJsonRecords,
} from "../logging/jsonJournal.js";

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
  let waitMs = 1;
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
      waitMs = Math.min(waitMs * 2, 8);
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

function fileStatInfo(filePath) {
  try {
    const stats = statSync(filePath);
    return {
      signature: `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}`,
      dev: stats.dev,
      ino: stats.ino,
      size: stats.size,
    };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function fileSignature(filePath) {
  return fileStatInfo(filePath)?.signature ?? null;
}

function readAppendedSlice(filePath, offset, length) {
  const fd = openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const bytesRead = readSync(
        fd,
        buffer,
        totalRead,
        length - totalRead,
        offset + totalRead,
      );
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    return totalRead === length ? buffer : null;
  } finally {
    closeSync(fd);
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

  const submissionKey = (courseSlug, submissionId, runId) =>
    `${courseSlug}\0${submissionId}\0${runId ?? ""}`;
  const anyRunSubmissionKey = (courseSlug, submissionId) =>
    `${courseSlug}\0${submissionId}`;

  function indexRow(entry, row) {
    entry.anyRunKeys.add(anyRunSubmissionKey(row.course, row.submissionId));
    entry.keys.add(submissionKey(row.course, row.submissionId, row.runId ?? null));
  }

  function readTableCache(table) {
    const filePath = tableFile(paths, table);
    const info = fileStatInfo(filePath);
    const signature = info?.signature ?? null;
    const cached = rowsCache.get(table);
    if (cached && cached.signature === signature) return cached;
    // 동일 파일에 새 JSONL 레코드만 추가된 경우 전체 재파싱 대신 증분 tail 읽기를 수행한다.
    if (
      cached &&
      info &&
      cached.dev === info.dev &&
      cached.ino === info.ino &&
      info.size > cached.size
    ) {
      const delta = info.size - cached.size;
      try {
        const chunk = readAppendedSlice(filePath, cached.size, delta);
        if (chunk && chunk[chunk.length - 1] === 0x0a) {
          const appended = parseJsonLines(chunk.toString("utf8"));
          for (const row of appended) {
            cached.rows.push(row);
            indexRow(cached, row);
          }
          cached.size = info.size;
          cached.signature = signature;
          return cached;
        }
      } catch {
        // 증분 읽기·파싱에 실패하면 아래 전체 읽기로 안전하게 복구한다.
      }
    }
    const rows = readJsonRecords(filePath);
    const latestInfo = fileStatInfo(filePath);
    const entry = {
      signature: latestInfo?.signature ?? null,
      dev: latestInfo?.dev ?? null,
      ino: latestInfo?.ino ?? null,
      size: latestInfo?.size ?? 0,
      rows,
      keys: new Set(),
      anyRunKeys: new Set(),
    };
    for (const row of rows) indexRow(entry, row);
    rowsCache.set(table, entry);
    return entry;
  }

  function readRows(table) {
    return readTableCache(table).rows;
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
    const entry = readTableCache(table);
    return runId === undefined
      ? entry.anyRunKeys.has(anyRunSubmissionKey(courseSlug, submissionId))
      : entry.keys.has(submissionKey(courseSlug, submissionId, runId));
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
    const filePath = tableFile(paths, table);
    const cached = rowsCache.get(table);
    const beforeSignature = cached ? fileSignature(filePath) : undefined;
    appendJsonRecord(filePath, record, { flush: false });
    if (cached && cached.signature === beforeSignature) {
      const afterInfo = fileStatInfo(filePath);
      cached.rows.push(record);
      indexRow(cached, record);
      cached.signature = afterInfo?.signature ?? null;
      cached.dev = afterInfo?.dev ?? null;
      cached.ino = afterInfo?.ino ?? null;
      cached.size = afterInfo?.size ?? cached.size;
    } else {
      invalidateRowsCache(table);
    }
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
