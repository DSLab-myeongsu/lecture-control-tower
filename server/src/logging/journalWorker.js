import { postWorkerResult } from "../workerMessages.js";
import { parentPort } from "node:worker_threads";
import {
  existsSync,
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
const helpLinkIndexByFile = new Map();
const workSnapshotIndexByFile = new Map();

function workSnapshotKey(record) {
  return `${record.id ?? ""}\0${record.studentSessionId ?? ""}`;
}

function getWorkSnapshotIndex(filePath) {
  let index = workSnapshotIndexByFile.get(filePath);
  if (index) {
    workSnapshotIndexByFile.delete(filePath);
    workSnapshotIndexByFile.set(filePath, index);
    return index;
  }
  index = new Set();
  for (const record of readJsonRecords(filePath)) {
    if (record.type === "work_snapshot")
      addBoundedKey(index, workSnapshotKey(record));
  }
  if (workSnapshotIndexByFile.size >= MAX_INDEX_FILES) {
    workSnapshotIndexByFile.delete(
      workSnapshotIndexByFile.keys().next().value,
    );
  }
  workSnapshotIndexByFile.set(filePath, index);
  return index;
}

function helpLinkKey(record) {
  return `${record.helpRequestId ?? ""}\0${record.snapshotId ?? ""}\0${
    record.snapshotRunId ?? record.runId ?? ""
  }`;
}

function getHelpLinkIndex(filePath) {
  let index = helpLinkIndexByFile.get(filePath);
  if (index) {
    helpLinkIndexByFile.delete(filePath);
    helpLinkIndexByFile.set(filePath, index);
    return index;
  }
  index = new Set();
  for (const record of readJsonRecords(filePath)) {
    if (record.type === "help_link")
      addBoundedKey(index, helpLinkKey(record));
  }
  if (helpLinkIndexByFile.size >= MAX_INDEX_FILES) {
    helpLinkIndexByFile.delete(helpLinkIndexByFile.keys().next().value);
  }
  helpLinkIndexByFile.set(filePath, index);
  return index;
}

function writeJournal(workerData) {
  try {
    const options = workerData.snapshotOptions;
    if (!options) {
      const entry = workerData.entry;
      // 저널 기록과 응답 사이에 중단되어도 링크를 중복 기록하지 않는다.
      if (entry.type === "help_link") {
        const index = getHelpLinkIndex(workerData.filePath);
        const key = helpLinkKey(entry);
        if (!index.has(key)) {
          appendLargeJsonRecord(workerData.filePath, entry, { flush: false });
          addBoundedKey(index, key);
        }
      } else {
        appendLargeJsonRecord(workerData.filePath, entry, { flush: false });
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
        const snapshotIndex = alreadyStored
          ? getWorkSnapshotIndex(workerData.filePath)
          : workSnapshotIndexByFile.get(workerData.filePath);
        const snapshotKey = workSnapshotKey(workerData.entry);
        if (!alreadyStored || !snapshotIndex.has(snapshotKey)) {
          appendLargeJsonRecord(workerData.filePath, workerData.entry, {
            flush: false,
          });
          if (snapshotIndex) addBoundedKey(snapshotIndex, snapshotKey);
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
