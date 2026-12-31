import { onWorkerResult } from "../workerMessages.js";
import { Worker } from "node:worker_threads";

export {
  writeJsonRecords,
  readJsonRecords,
  parseJsonLines,
  appendJsonRecord,
  appendLargeJsonRecord,
} from "./jsonJournalIo.js";

// 대용량 저널 처리는 파일별 순서를 유지한 채 이벤트 루프 밖에서 수행한다.
const pendingWrites = new Map();
const idleWorkers = [];
const idleCleanups = new WeakMap();
const activeWorkers = new Set();
const retiringWorkers = new WeakSet();
const lastWorkerByFile = new Map();
const waitingJobs = [];
const MAX_WAITING_JOBS = 1000;
const MAX_AFFINITY_ENTRIES = 512;
const JOURNAL_WORKER_TIMEOUT_MS = 60_000;
const maxWorkers = 4;
let workerCount = 0;

function rememberFileWorker(filePath, worker) {
  lastWorkerByFile.delete(filePath);
  lastWorkerByFile.set(filePath, worker);
  while (lastWorkerByFile.size > MAX_AFFINITY_ENTRIES) {
    lastWorkerByFile.delete(lastWorkerByFile.keys().next().value);
  }
}

function forgetWorkerAffinity(worker) {
  for (const [filePath, mapped] of lastWorkerByFile) {
    if (mapped === worker) lastWorkerByFile.delete(filePath);
  }
}

function acquireIdleWorker(filePath) {
  const preferred = lastWorkerByFile.get(filePath);
  if (preferred) {
    const preferredIndex = idleWorkers.indexOf(preferred);
    if (preferredIndex !== -1) {
      idleWorkers.splice(preferredIndex, 1);
      return preferred;
    }
  }
  return idleWorkers.pop();
}

function parkIdleWorker(worker) {
  const onIdleFailure = () => {
    const index = idleWorkers.indexOf(worker);
    if (index === -1) return;
    idleWorkers.splice(index, 1);
    detachIdleWorker(worker);
    forgetWorkerAffinity(worker);
    workerCount = Math.max(0, workerCount - 1);
    void worker.terminate().catch(() => {});
    dispatchJobs();
  };
  worker.once("error", onIdleFailure);
  worker.once("exit", onIdleFailure);
  idleCleanups.set(worker, () => {
    worker.off("error", onIdleFailure);
    worker.off("exit", onIdleFailure);
  });
  idleWorkers.push(worker);
  worker.unref();
}

function detachIdleWorker(worker) {
  const detach = idleCleanups.get(worker);
  if (detach) {
    idleCleanups.delete(worker);
    detach();
  }
}

function dispatchJobs() {
  while (
    waitingJobs.length &&
    (idleWorkers.length || workerCount < maxWorkers)
  ) {
    const job = waitingJobs.shift();
    let worker = acquireIdleWorker(job.data.filePath);
    if (worker) {
      detachIdleWorker(worker);
    } else {
      try {
        worker = new Worker(new URL("./journalWorker.js", import.meta.url));
        workerCount++;
      } catch (error) {
        job.reject(error);
        continue;
      }
    }
    worker.ref();
    activeWorkers.add(worker);
    rememberFileWorker(job.data.filePath, worker);
    let settled = false;
    const cleanup = () => {
      activeWorkers.delete(worker);
      clearTimeout(timeout);
      removeResultListener();
      worker.off("error", onError);
      worker.off("exit", onExit);
    };
    const onMessage = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (retiringWorkers.has(worker)) {
        retiringWorkers.delete(worker);
        forgetWorkerAffinity(worker);
        workerCount = Math.max(0, workerCount - 1);
        void worker.terminate().catch(() => {});
      } else {
        parkIdleWorker(worker);
      }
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
      if (settled) return;
      settled = true;
      cleanup();
      retiringWorkers.delete(worker);
      forgetWorkerAffinity(worker);
      workerCount = Math.max(0, workerCount - 1);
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
    const timeout = setTimeout(
      () =>
        onError(
          Object.assign(new Error("Journal worker timed out"), {
            code: "JOURNAL_WRITE_TIMEOUT",
          }),
        ),
      JOURNAL_WORKER_TIMEOUT_MS,
    );
    timeout.unref?.();
    const removeResultListener = onWorkerResult(worker, onMessage);
    worker.once("error", onError);
    worker.once("exit", onExit);
    try {
      worker.postMessage(job.data);
    } catch (error) {
      onError(error);
    }
  }
}

export function closeJournalWorkers() {
  lastWorkerByFile.clear();
  while (idleWorkers.length > 0) {
    const worker = idleWorkers.pop();
    detachIdleWorker(worker);
    workerCount = Math.max(0, workerCount - 1);
    void worker.terminate().catch(() => {});
  }
  for (const worker of [...activeWorkers]) {
    retiringWorkers.add(worker);
  }
}

export function appendJsonRecordAsync(filePath, entry, snapshotOptions = null) {
  const previous = pendingWrites.get(filePath) ?? Promise.resolve();
  const operation = previous
    .catch(() => {})
    .then(
      () =>
        new Promise((resolve, reject) => {
          if (waitingJobs.length >= MAX_WAITING_JOBS) {
            reject(
              Object.assign(new Error("Journal write queue is full"), {
                code: "JOURNAL_QUEUE_FULL",
              }),
            );
            return;
          }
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
