import { parentPort, workerData } from "node:worker_threads";
import {
  existsSync,
  writeFileSync,
  renameSync,
  rmSync,
  copyFileSync,
  openSync,
  fsyncSync,
  closeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { appendLargeJsonRecord, readJsonRecords } from "./jsonJournal.js";
function writeJournal(workerData) {
  try {
    const options = workerData.snapshotOptions;
    if (!options) {
      const entry = workerData.entry;
      // 저널 기록과 응답 사이에 중단되어도 링크를 중복 기록하지 않는다.
      if (
        entry.type !== "help_link" ||
        !readJsonRecords(workerData.filePath).some(
          (record) =>
            record.type === "help_link" &&
            record.helpRequestId === entry.helpRequestId &&
            record.snapshotId === entry.snapshotId &&
            (record.snapshotRunId ?? record.runId) ===
              (entry.snapshotRunId ?? entry.runId),
        )
      ) {
        appendLargeJsonRecord(workerData.filePath, entry);
      }
    } else {
      const alreadyStored = existsSync(options.snapshotPath);
      if (!alreadyStored) {
        const temporary = `${options.snapshotPath}.${randomUUID()}.tmp`;
        try {
          if (options.normalizedPath) {
            copyFileSync(options.normalizedPath, temporary);
            const descriptor = openSync(temporary, "r+");
            try {
              fsyncSync(descriptor);
            } finally {
              closeSync(descriptor);
            }
          } else
            writeFileSync(temporary, JSON.stringify(options.snapshot), {
              flag: "wx",
              mode: 0o600,
              flush: true,
            });
          renameSync(temporary, options.snapshotPath);
        } finally {
          rmSync(temporary, { force: true });
        }
      }
      // 본문을 먼저 저장하여 메타데이터 실패 시 중복 없이 참조를 복구한다.

      if (
        options.journal &&
        (!alreadyStored ||
          !readJsonRecords(workerData.filePath).some(
            (record) =>
              record.type === "work_snapshot" &&
              record.id === workerData.entry.id &&
              record.studentSessionId === workerData.entry.studentSessionId,
          ))
      ) {
        appendLargeJsonRecord(workerData.filePath, workerData.entry);
      }
    }
    parentPort.postMessage({ ok: true });
  } catch (error) {
    parentPort.postMessage({
      ok: false,
      code: error.code,
      message: error.message,
    });
  }
}
if (workerData) writeJournal(workerData);
else parentPort.on("message", writeJournal);
