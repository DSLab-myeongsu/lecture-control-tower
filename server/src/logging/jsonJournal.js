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
const activeWorkers = new Set();
const retiringWorkers = new WeakSet();
const waitingJobs = [];
const MAX_WAITING_JOBS = 1000;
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
    activeWorkers.add(worker);
    const cleanup = () => {
      activeWorkers.delete(worker);
      removeResultListener();
      worker.off("error", onError);
      worker.off("exit", onExit);
    };
    const onMessage = (result) => {
      cleanup();
      if (retiringWorkers.has(worker)) {
        retiringWorkers.delete(worker);
        workerCount = Math.max(0, workerCount - 1);
        void worker.terminate().catch(() => {});
      } else {
        idleWorkers.push(worker);
        worker.unref();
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
  while (idleWorkers.length > 0) {
    const worker = idleWorkers.pop();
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
