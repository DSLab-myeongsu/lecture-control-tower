import {
  mkdirSync,
  appendFileSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  copyFileSync,
  constants,
  openSync,
  closeSync,
  readSync,
  fstatSync,
  statSync,
  ftruncateSync,
  writeSync,
  fsyncSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { writeAtomicFile } from "../storage/atomicFile.js";

// 끝단 검증이 끝난 JSONL 파일의 마지막 크기를 기억해 불필요한 파일 열기를 줄인다.
const MAX_VERIFIED_TAILS = 256;
const verifiedTailSizes = new Map();

function rememberTailSize(filePath, size) {
  verifiedTailSizes.delete(filePath);
  verifiedTailSizes.set(filePath, size);
  while (verifiedTailSizes.size > MAX_VERIFIED_TAILS) {
    verifiedTailSizes.delete(verifiedTailSizes.keys().next().value);
  }
}

function fileSizeOrNull(filePath) {
  try {
    return statSync(filePath).size;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export function writeJsonRecords(filePath, records) {
  const content = filePath.endsWith(".jsonl")
    ? records.map((record) => JSON.stringify(record) + "\n").join("")
    : `${JSON.stringify(records, null, 2)}\n`;
  writeAtomicFile(filePath, content);
  if (filePath.endsWith(".jsonl")) {
    rememberTailSize(filePath, Buffer.byteLength(content, "utf8"));
  }
}

export function readJsonRecords(filePath) {
  let content;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const records = filePath.endsWith(".jsonl")
    ? parseJsonLines(content)
    : JSON.parse(content);
  if (!Array.isArray(records)) throw new Error("Journal must be a JSON array");
  return records;
}

// 마지막 쓰기 중단만 허용하며 중간 레코드 손상은 숨기지 않는다.
export function parseJsonLines(content) {
  const lines = content.split(/\r?\n/);
  const records = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch (error) {
      if (index !== lines.length - 1 || content.endsWith("\n")) throw error;
    }
  }
  return records;
}

function repairJournalTail(filePath) {
  let descriptor;
  try {
    descriptor = openSync(filePath, "r+");
    const size = fstatSync(descriptor).size;
    if (!size) return 0;
    const lastByte = Buffer.alloc(1);
    readSync(descriptor, lastByte, 0, 1, size - 1);
    if (lastByte[0] === 10) return size;
    const content = readFileSync(filePath);
    const boundary = content.lastIndexOf(10) + 1;
    const tail = content.subarray(boundary);
    try {
      JSON.parse(tail.toString("utf8"));
    } catch {
      // 손상된 끝단 원본을 별도 파일에 보존한 뒤 정상 레코드까지만 복구한다.
      writeAtomicFile(filePath + "." + randomUUID() + ".corrupt", tail);
      ftruncateSync(descriptor, boundary);
      fsyncSync(descriptor);
      return boundary;
    }
    writeSync(descriptor, Buffer.from("\n"), 0, 1, size);
    fsyncSync(descriptor);
    return size + 1;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return 0;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function appendJsonRecord(
  filePath,
  entry,
  { forceTailCheck = false } = {},
) {
  if (filePath.endsWith(".jsonl")) {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const expectedSize = verifiedTailSizes.get(filePath);
    const currentSize = fileSizeOrNull(filePath);
    let baseSize;
    if (
      forceTailCheck ||
      expectedSize === undefined ||
      currentSize === null ||
      currentSize !== expectedSize
    ) {
      baseSize = repairJournalTail(filePath);
    } else {
      baseSize = currentSize;
    }
    const serialized = JSON.stringify(entry) + "\n";
    try {
      appendFileSync(filePath, serialized, {
        mode: 0o600,
        flush: true,
      });
      rememberTailSize(
        filePath,
        baseSize + Buffer.byteLength(serialized, "utf8"),
      );
    } catch (error) {
      verifiedTailSizes.delete(filePath);
      throw error;
    }
    return;
  }
  const records = readJsonRecords(filePath);
  records.push(entry);
  writeJsonRecords(filePath, records);
}

// 기존 JSON 배열 저널도 원자적 교체로 호환한다.
export function appendLargeJsonRecord(filePath, entry) {
  if (filePath.endsWith(".jsonl")) return appendJsonRecord(filePath, entry);
  if (!existsSync(filePath)) return writeJsonRecords(filePath, [entry]);
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  let descriptor;
  try {
    copyFileSync(filePath, temporaryPath, constants.COPYFILE_EXCL);
    descriptor = openSync(temporaryPath, "r+");
    const size = fstatSync(descriptor).size;
    const tail = Buffer.alloc(2);
    if (
      size < 3 ||
      readSync(descriptor, tail, 0, 2, size - 2) !== 2 ||
      tail.toString() !== "]\n"
    ) {
      closeSync(descriptor);
      descriptor = undefined;
      return appendJsonRecord(filePath, entry);
    }
    const empty = size === 3;
    const insertionPoint = empty ? 1 : size - 3;
    if (!empty) {
      const preceding = Buffer.alloc(1);
      readSync(descriptor, preceding, 0, 1, insertionPoint);
      if (preceding.toString() !== "\n") {
        closeSync(descriptor);
        descriptor = undefined;
        return appendJsonRecord(filePath, entry);
      }
    }
    const addition = Buffer.from(
      `${empty ? "" : ","}\n${JSON.stringify(entry, null, 2)
        .split("\n")
        .map((line) => "  " + line)
        .join("\n")}\n]\n`,
    );
    ftruncateSync(descriptor, insertionPoint);
    let offset = 0;
    while (offset < addition.length)
      offset += writeSync(
        descriptor,
        addition,
        offset,
        addition.length - offset,
        insertionPoint + offset,
      );
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, filePath);
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temporaryPath, { force: true });
  }
}

// 대용량 저널 처리는 파일별 순서를 유지한 채 이벤트 루프 밖에서 수행한다.
const pendingWrites = new Map();
const idleWorkers = [];
const waitingJobs = [];
const maxWorkers = 2;
let workerCount = 0;

function dispatchJobs() {
  while (
    waitingJobs.length &&
    (idleWorkers.length || workerCount < maxWorkers)
  ) {
    const job = waitingJobs.shift();
    let worker = idleWorkers.pop();
    if (!worker) {
      try {
        worker = new Worker(new URL("./journalWorker.js", import.meta.url));
        workerCount++;
      } catch (error) {
        job.reject(error);
        continue;
      }
    }
    worker.ref();
    const cleanup = () => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
    };
    const onMessage = (result) => {
      cleanup();
      idleWorkers.push(worker);
      worker.unref();
      if (result.ok) job.resolve();
      else
        job.reject(
          Object.assign(new Error(result.message), {
            code: result.code ?? "JOURNAL_WRITE_FAILED",
          }),
        );
      dispatchJobs();
    };
    const onError = (error) => {
      cleanup();
      workerCount--;
      worker.terminate().catch(() => {});
      job.reject(error);
      dispatchJobs();
    };
    const onExit = () =>
      onError(
        Object.assign(new Error("Journal worker exited"), {
          code: "JOURNAL_WRITE_FAILED",
        }),
      );
    worker.once("message", onMessage);
    worker.once("error", onError);
    worker.once("exit", onExit);
    try {
      worker.postMessage(job.data);
    } catch (error) {
      onError(error);
    }
  }
}

export function appendJsonRecordAsync(filePath, entry, snapshotOptions = null) {
  const previous = pendingWrites.get(filePath) ?? Promise.resolve();
  const operation = previous
    .catch(() => {})
    .then(
      () =>
        new Promise((resolve, reject) => {
          waitingJobs.push({
            data: { filePath, entry, snapshotOptions },
            resolve,
            reject,
          });
          dispatchJobs();
        }),
    );
  pendingWrites.set(filePath, operation);
  operation
    .finally(() => {
      if (pendingWrites.get(filePath) === operation)
        pendingWrites.delete(filePath);
    })
    .catch(() => {});
  return operation;
}
