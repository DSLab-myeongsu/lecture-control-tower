import { postWorkerResult } from "../workerMessages.js";
import { parentPort } from "node:worker_threads";
import {
  existsSync,
  statSync,
  writeFileSync,
  renameSync,
  rmSync,
  copyFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { appendLargeJsonRecord, readJsonRecords } from "./jsonJournalIo.js";

const MAX_INDEX_ENTRIES_PER_FILE = 10_000;
const MAX_INDEX_FILES = 256;

function addBoundedKey(index, key) {
  if (index.size >= MAX_INDEX_ENTRIES_PER_FILE && !index.has(key)) {
    index.delete(index.keys().next().value);
  }
  index.add(key);
}

// 다른 워커나 외부 쓰기로 파일이 바뀐 경우 캐시된 중복 제거 인덱스를 무효화한다.
function fileSignature(filePath) {
  try {
    const stats = statSync(filePath);
    return `${stats.size}:${stats.mtimeMs}`;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

const helpLinkIndexByFile = new Map();
const workSnapshotIndexByFile = new Map();

function workSnapshotKey(record) {
  return `${record.id ?? ""}\0${record.studentSessionId ?? ""}`;
}

function getWorkSnapshotIndex(filePath) {
  const signature = fileSignature(filePath);
  let cached = workSnapshotIndexByFile.get(filePath);
  if (cached && cached.signature === signature) {
    workSnapshotIndexByFile.delete(filePath);
    workSnapshotIndexByFile.set(filePath, cached);
    return cached;
  }
  const index = new Set();
  for (const record of readJsonRecords(filePath)) {
    if (record.type === "work_snapshot")
      addBoundedKey(index, workSnapshotKey(record));
  }
  cached = { signature: fileSignature(filePath), index };
  if (workSnapshotIndexByFile.size >= MAX_INDEX_FILES) {
    workSnapshotIndexByFile.delete(workSnapshotIndexByFile.keys().next().value);
  }
  workSnapshotIndexByFile.set(filePath, cached);
  return cached;
}

function helpLinkKey(record) {
  return `${record.helpRequestId ?? ""}\0${record.snapshotId ?? ""}\0${
    record.snapshotRunId ?? record.runId ?? ""
  }`;
}

function getHelpLinkIndex(filePath) {
  const signature = fileSignature(filePath);
  let cached = helpLinkIndexByFile.get(filePath);
  if (cached && cached.signature === signature) {
    helpLinkIndexByFile.delete(filePath);
    helpLinkIndexByFile.set(filePath, cached);
    return cached;
  }
  const index = new Set();
  for (const record of readJsonRecords(filePath)) {
    if (record.type === "help_link") addBoundedKey(index, helpLinkKey(record));
  }
  cached = { signature: fileSignature(filePath), index };
  if (helpLinkIndexByFile.size >= MAX_INDEX_FILES) {
    helpLinkIndexByFile.delete(helpLinkIndexByFile.keys().next().value);
  }
  helpLinkIndexByFile.set(filePath, cached);
  return cached;
}

function refreshCachedSignature(cache, filePath) {
  const cached = cache.get(filePath);
  if (cached) cached.signature = fileSignature(filePath);
}

function writeJournal(workerData) {
  try {
    const options = workerData.snapshotOptions;
    if (!options) {
      const entry = workerData.entry;
      // 저널 기록과 응답 사이에 중단되어도 링크를 중복 기록하지 않는다.
      if (entry.type === "help_link") {
        const cached = getHelpLinkIndex(workerData.filePath);
        const key = helpLinkKey(entry);
        if (!cached.index.has(key)) {
          appendLargeJsonRecord(workerData.filePath, entry, { flush: false });
          addBoundedKey(cached.index, key);
          cached.signature = fileSignature(workerData.filePath);
          refreshCachedSignature(workSnapshotIndexByFile, workerData.filePath);
        }
      } else {
        appendLargeJsonRecord(workerData.filePath, entry, { flush: false });
        refreshCachedSignature(helpLinkIndexByFile, workerData.filePath);
        refreshCachedSignature(workSnapshotIndexByFile, workerData.filePath);
      }
    } else {
      const alreadyStored = existsSync(options.snapshotPath);
      if (!alreadyStored) {
        const temporary = `${options.snapshotPath}.${randomUUID()}.tmp`;
        try {
          if (options.normalizedPath) {
            copyFileSync(options.normalizedPath, temporary);
          } else
            writeFileSync(temporary, JSON.stringify(options.snapshot), {
              flag: "wx",
              mode: 0o600,
              flush: false,
            });
          renameSync(temporary, options.snapshotPath);
        } finally {
          rmSync(temporary, { force: true });
        }
      }
      // 본문을 먼저 저장하여 메타데이터 실패 시 중복 없이 참조를 복구한다.

      if (options.journal) {
        const cached = alreadyStored
          ? getWorkSnapshotIndex(workerData.filePath)
          : workSnapshotIndexByFile.get(workerData.filePath);
        const snapshotKey = workSnapshotKey(workerData.entry);
        if (!alreadyStored || !cached.index.has(snapshotKey)) {
          appendLargeJsonRecord(workerData.filePath, workerData.entry, {
            flush: false,
          });
          if (cached) {
            addBoundedKey(cached.index, snapshotKey);
            cached.signature = fileSignature(workerData.filePath);
          }
          refreshCachedSignature(helpLinkIndexByFile, workerData.filePath);
        }
      }
    }
    postWorkerResult(parentPort, { ok: true });
  } catch (error) {
    postWorkerResult(parentPort, {
      ok: false,
      code: error.code,
      message: error.message,
    });
  }
}
parentPort.on("message", writeJournal);
