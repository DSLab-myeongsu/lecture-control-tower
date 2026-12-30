import { appendFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { appendFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeJsonRecords } from "./jsonJournal.js";

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_ARCHIVES = 10;
const DEFAULT_FLUSH_INTERVAL_MS = 150;
const DEFAULT_MAX_BUFFERED_ENTRIES = 2048;

export function createRuntimeJournal(
  directory,
  maxBytes = DEFAULT_MAX_BYTES,
  {
    maxArchives = DEFAULT_MAX_ARCHIVES,
    asyncBatch = false,
    flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS,
    maxBufferedEntries = DEFAULT_MAX_BUFFERED_ENTRIES,
    onWriteError = null,
  } = {},
) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024)
    throw new Error("Invalid runtime log size");
  if (
    maxArchives !== Infinity &&
    (!Number.isSafeInteger(maxArchives) || maxArchives < 0)
  )
    throw new Error("Invalid runtime log archive count");
  if (!directory) {
    const noop = () => {};
    noop.flushSync = () => {};
    return noop;
  }
  const currentPath = join(directory, "runtime.jsonl");
  const archivePath = (index) =>
    join(directory, `runtime.${String(index).padStart(6, "0")}.jsonl`);
  let currentBytes = 0;
  let archiveIndex = 0;
  let directoryEnsured = false;

  function ensureDirectorySync() {
    if (directoryEnsured) return;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    directoryEnsured = true;
  }

  async function ensureDirectoryAsync() {
    if (directoryEnsured) return;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    directoryEnsured = true;
  }

  function rotateSync() {
    if (maxArchives === 0) {
      writeJsonRecords(currentPath, []);
    } else {
      try {
        renameSync(currentPath, archivePath(++archiveIndex));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (Number.isFinite(maxArchives)) {
        const expiredIndex = archiveIndex - maxArchives;
        if (expiredIndex > 0) {
          try {
            rmSync(archivePath(expiredIndex), { force: true });
          } catch {
            // 정리 실패가 현재 로그 기록을 중단하지 않게 한다.
          }
        }
      }
    }
    currentBytes = 0;
  }

  function writeLineSync(serializedLine) {
    const entryBytes = Buffer.byteLength(serializedLine, "utf8");
    if (currentBytes && currentBytes + entryBytes > maxBytes) rotateSync();
    ensureDirectorySync();
    // 진단용 런타임 로그는 줄 단위 fsync·statSync를 생략해 운영 중 이벤트 루프 블로킹을 줄인다.
    appendFileSync(currentPath, serializedLine, { mode: 0o600, flush: false });
    currentBytes += entryBytes;
  }

  if (!asyncBatch) {
    const write = (entry) => {
      // 개별 이벤트를 분할하지 않도록 추가하기 전에 파일을 교체한다.
      writeLineSync(JSON.stringify(entry) + "\n");
    };
    write.flushSync = () => {};
    return write;
  }

  // 운영 환경에서는 짧은 배치 주기로 비동기 기록해 이벤트 루프 블로킹을 방지한다.
  let pending = [];
  let flushTimer = null;
  let droppedCount = 0;
  let writeChain = Promise.resolve();
  let syncGeneration = 0;
  const inFlightBatches = [];

  async function rotateAsync() {
    if (maxArchives === 0) {
      await writeFile(currentPath, "", { mode: 0o600 });
    } else {
      try {
        await rename(currentPath, archivePath(++archiveIndex));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (Number.isFinite(maxArchives)) {
        const expiredIndex = archiveIndex - maxArchives;
        if (expiredIndex > 0) {
          try {
            await rm(archivePath(expiredIndex), { force: true });
          } catch {
            // 정리 실패가 현재 로그 기록을 중단하지 않게 한다.
          }
        }
      }
    }
    currentBytes = 0;
  }

  function flushAsync() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!pending.length) return writeChain;
    const batch = [];
    if (droppedCount > 0) {
      batch.push(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          event: "runtime_journal_dropped",
          droppedCount,
        }) + "\n",
      );
      droppedCount = 0;
    }
    batch.push(...pending.splice(0));
    const tracker = { lines: batch, committed: 0, dispatched: 0 };
    const generation = syncGeneration;
    inFlightBatches.push(tracker);
    writeChain = writeChain
      .then(async () => {
        if (generation !== syncGeneration) return;
        let chunk = "";
        let chunkBytes = 0;
        let chunkCount = 0;
        const commitChunk = async () => {
          if (!chunk || generation !== syncGeneration) return;
          tracker.dispatched += chunkCount;
          try {
            await ensureDirectoryAsync();
            await appendFile(currentPath, chunk, { mode: 0o600, flush: false });
          } catch (error) {
            tracker.dispatched -= chunkCount;
            throw error;
          }
          if (generation !== syncGeneration) return;
          currentBytes += chunkBytes;
          tracker.committed += chunkCount;
          chunk = "";
          chunkBytes = 0;
          chunkCount = 0;
        };
        for (const line of batch) {
          if (generation !== syncGeneration) return;
          const lineBytes = Buffer.byteLength(line, "utf8");
          if (
            currentBytes + chunkBytes > 0 &&
            currentBytes + chunkBytes + lineBytes > maxBytes
          ) {
            await commitChunk();
            if (generation !== syncGeneration) return;
            await rotateAsync();
            if (generation !== syncGeneration) return;
          }
          chunk += line;
          chunkBytes += lineBytes;
          chunkCount++;
        }
        await commitChunk();
      })
      .catch((error) => {
        // 비동기 진단 로그 쓰기 오류가 프로세스를 중단하지 않게 하되, 호출자에 오류를 알린다.
        if (typeof onWriteError === "function") {
          try {
            onWriteError(error);
          } catch {
            // 오류 콜백 실패가 프로세스를 중단하지 않게 한다.
          }
        }
      })
      .finally(() => {
        const index = inFlightBatches.indexOf(tracker);
        if (index !== -1) inFlightBatches.splice(index, 1);
      });
    return writeChain;
  }

  const write = (entry) => {
    const serializedLine = JSON.stringify(entry) + "\n";
    if (pending.length >= maxBufferedEntries) {
      const removed = pending.length - maxBufferedEntries + 1;
      pending.splice(0, removed);
      droppedCount += removed;
    }
    pending.push(serializedLine);
    if (pending.length >= 64) {
      void flushAsync();
      return;
    }
    if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void flushAsync();
      }, flushIntervalMs);
      flushTimer.unref?.();
    }
  };

  write.flush = () => flushAsync();
  write.flushSync = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    // 진행 중인 비동기 배치가 동기 플러시와 경합하지 않도록 세대를 올리고 미기록 항목을 회수한다.
    syncGeneration++;
    const remaining = [];
    for (const tracker of inFlightBatches.splice(0)) {
      const start = Math.max(tracker.committed, tracker.dispatched);
      if (start < tracker.lines.length) {
        remaining.push(...tracker.lines.slice(start));
      }
    }
    if (droppedCount > 0) {
      remaining.push(
        JSON.stringify({
          timestamp: new Date().toISOString(),
          level: "warn",
          event: "runtime_journal_dropped",
          droppedCount,
        }) + "\n",
      );
      droppedCount = 0;
    }
    if (pending.length) remaining.push(...pending.splice(0));
    for (const line of remaining) {
      try {
        writeLineSync(line);
      } catch {
        // 종료 시점 기록 실패가 정상 종료를 막지 않게 한다.
      }
    }
  };
  return write;
}
