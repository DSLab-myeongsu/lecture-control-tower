import { renameSync } from "node:fs";
import { join } from "node:path";
import {
  appendJsonRecord,
  writeJsonRecords,
} from "../src/logging/jsonJournal.js";

export function createRuntimeJournal(directory, maxBytes = 10 * 1024 * 1024) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024)
    throw new Error("Invalid runtime log size");
  if (!directory) return () => {};
  const currentPath = join(directory, "runtime.jsonl");
  let currentBytes = 0;
  let archiveIndex = 0;
  writeJsonRecords(currentPath, []);
  return (entry) => {
    // 개별 이벤트를 분할하지 않도록 추가하기 전에 파일을 교체한다.
    const entryBytes = Buffer.byteLength(JSON.stringify(entry) + "\n");
    if (currentBytes && currentBytes + entryBytes > maxBytes) {
      renameSync(
        currentPath,
        join(
          directory,
          `runtime.${String(++archiveIndex).padStart(6, "0")}.jsonl`,
        ),
      );
      currentBytes = 0;
    }
    appendJsonRecord(currentPath, entry);
    currentBytes += entryBytes;
  };
}
