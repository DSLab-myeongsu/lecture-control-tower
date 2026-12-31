import { onWorkerResult } from "../workerMessages.js";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const INLINE_JSON_BYTES = 256 * 1024;
const UPLOAD_WORKER_TIMEOUT_MS = 60_000;

// 검증된 요청 오류만 HTTP 4xx 응답으로 처리한다.
export class RequestBodyError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = "RequestBodyError";
    this.code = code;
    this.status = status;
  }
}

const MAX_UPLOAD_WORKERS = 6;
const MAX_IDLE_UPLOAD_WORKERS = MAX_UPLOAD_WORKERS;
const MAX_WAITING_UPLOAD_JOBS = 256;
// 서버별 워커 풀을 사용하여 한 서버의 종료가 다른 서버에 영향을 주지 않도록 한다.
export function createUploadWorkerPool({
  maxWaitingJobs = MAX_WAITING_UPLOAD_JOBS,
} = {}) {
  const idleUploadWorkers = [];
  const idleCleanups = new WeakMap();
  const activeUploadWorkers = new Set();
  const waitingJobs = [];
  let uploadWorkersClosed = false;

  function detachIdleWorker(worker) {
    const detach = idleCleanups.get(worker);
    if (detach) {
      idleCleanups.delete(worker);
      detach();
    }
  }

  function acquireUploadWorker() {
    const existing = idleUploadWorkers.pop();
    if (existing) {
      detachIdleWorker(existing);
      existing.ref();
      return existing;
    }
    if (activeUploadWorkers.size >= MAX_UPLOAD_WORKERS) return null;
    return new Worker(new URL("./uploadWorker.js", import.meta.url));
  }

  function releaseUploadWorker(worker) {
    if (
      !uploadWorkersClosed &&
      idleUploadWorkers.length < MAX_IDLE_UPLOAD_WORKERS
    ) {
      const onIdleFailure = () => {
        const index = idleUploadWorkers.indexOf(worker);
        if (index === -1) return;
        idleUploadWorkers.splice(index, 1);
        detachIdleWorker(worker);
        void worker.terminate().catch(() => {});
      };
      worker.once("error", onIdleFailure);
      worker.once("exit", onIdleFailure);
      idleCleanups.set(worker, () => {
        worker.off("error", onIdleFailure);
        worker.off("exit", onIdleFailure);
      });
      worker.unref();
      idleUploadWorkers.push(worker);
      return;
    }
    void worker.terminate().catch(() => {});
  }

  function close() {
    uploadWorkersClosed = true;
    while (waitingJobs.length > 0) {
      const job = waitingJobs.shift();
      job.reject(
        new RequestBodyError("SERVER_CLOSING", "Server is shutting down", 503),
      );
    }
    while (idleUploadWorkers.length > 0) {
      const worker = idleUploadWorkers.pop();
      detachIdleWorker(worker);
      void worker.terminate().catch(() => {});
    }
    for (const worker of activeUploadWorkers) {
      void worker.terminate().catch(() => {});
    }
    activeUploadWorkers.clear();
  }

  function dispatchWaiting() {
    while (!uploadWorkersClosed && waitingJobs.length > 0) {
      const worker = acquireUploadWorker();
      if (!worker) break;
      const job = waitingJobs.shift();
      runOnWorker(worker, job.workerData, job.resolve, job.reject);
    }
  }

  function runOnWorker(worker, workerData, resolve, reject) {
    activeUploadWorkers.add(worker);
    let answered = false;
    const finish = (callback, reusable) => {
      if (answered) return;
      answered = true;
      activeUploadWorkers.delete(worker);
      clearTimeout(timer);
      removeResultListener();
      worker.off("error", onError);
      worker.off("exit", onExit);
      if (reusable) releaseUploadWorker(worker);
      else void worker.terminate();
      dispatchWaiting();
      callback();
    };
    const timer = setTimeout(() => {
      finish(
        () =>
          reject(
            Object.assign(new Error("Upload worker timed out"), {
              code: "UPLOAD_WORKER_TIMEOUT",
              stage: "worker_runtime",
            }),
          ),
        false,
      );
    }, UPLOAD_WORKER_TIMEOUT_MS);
    timer.unref?.();
    const removeResultListener = onWorkerResult(worker, (message) => {
      if (message.error) {
        finish(
          () =>
            reject(
              Object.assign(new Error(message.error), {
                code: message.code ?? "UPLOAD_WORKER_FAILED",
                stage: message.stage,
              }),
            ),
          true,
        );
      } else {
        finish(() => resolve(message.result), true);
      }
    });
    const onError = (error) => {
      finish(
        () => reject(Object.assign(error, { stage: "worker_runtime" })),
        false,
      );
    };
    const onExit = (code) => {
      finish(
        () =>
          reject(
            Object.assign(
              new Error(
                code === 0
                  ? "Upload worker exited"
                  : `Upload worker exited (${code})`,
              ),
              {
                code: "UPLOAD_WORKER_FAILED",
                stage: "worker_runtime",
              },
            ),
          ),
        false,
      );
    };
    worker.once("error", onError);
    worker.once("exit", onExit);
    try {
      worker.postMessage(workerData);
    } catch (error) {
      onError(error);
    }
  }

  function processUpload(workerData) {
    if (uploadWorkersClosed) {
      return Promise.reject(
        new RequestBodyError("SERVER_CLOSING", "Server is shutting down", 503),
      );
    }
    return new Promise((resolve, reject) => {
      const worker = acquireUploadWorker();
      if (worker) {
        runOnWorker(worker, workerData, resolve, reject);
      } else if (waitingJobs.length >= maxWaitingJobs) {
        reject(
          new RequestBodyError(
            "UPLOAD_QUEUE_FULL",
            "Server upload queue is full",
            503,
          ),
        );
      } else {
        waitingJobs.push({ workerData, resolve, reject });
      }
    });
  }
  return { processUpload, close };
}

// 독립적인 저수준 호출에서도 기존 인터페이스를 유지한다.
export const { processUpload } = createUploadWorkerPool();

export function sendJson(response, status, body) {
  // 사용자 데이터나 요청 본문 대신 서버가 정한 오류 코드만 로그에 전달한다.
  if (
    status >= 400 &&
    typeof body?.code === "string" &&
    /^[A-Z][A-Z0-9_]{1,79}$/.test(body.code)
  )
    response.lctErrorCode = body.code;
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  if (typeof response.lctEndJson === "function") {
    response.lctEndJson(body);
    return;
  }
  response.end(JSON.stringify(body));
}

function validate(data) {
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new RequestBodyError("INVALID_JSON_OBJECT", "JSON object required");
  return data;
}

function parseBody(bytes) {
  let data;
  try {
    data = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new RequestBodyError("INVALID_JSON", "Invalid JSON");
    throw error;
  }
  return validate(data);
}

// 부분 쓰기를 고려하여 명시적인 파일 오프셋을 사용한다.
async function writeChunk(file, chunk, position) {
  let written = 0;
  while (written < chunk.length) {
    const { bytesWritten } = await file.write(
      chunk,
      written,
      chunk.length - written,
      position + written,
    );
    if (!bytesWritten)
      throw Object.assign(new Error("Upload file write stalled"), {
        code: "UPLOAD_WRITE_FAILED",
      });
    written += bytesWritten;
  }
}

// 신뢰할 수 없는 선언 길이로 메모리를 할당하지 않는다.
export async function readBinary(request, maxBytes) {
  const tooLarge = () =>
    new RequestBodyError("REQUEST_TOO_LARGE", "Request too large", 413);
  if (Number(request.headers["content-length"]) > maxBytes) throw tooLarge();
  const chunks = [];
  let receivedBytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    receivedBytes += chunk.length;
    if (receivedBytes > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, receivedBytes);
}

export async function readJson(
  request,
  maxBytes = 8192,
  { spool = false, uploadProcessor = processUpload } = {},
) {
  const tooLarge = () =>
    new RequestBodyError("REQUEST_TOO_LARGE", "Request too large", 413);
  if (Number(request.headers["content-length"]) > maxBytes) throw tooLarge();
  if (request.lctPreParsedPacket !== undefined) {
    return validate(request.lctPreParsedPacket);
  }
  const chunks = [];
  let receivedBytes = 0;
  let directory,
    file,
    stage = "read_body";
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      receivedBytes += chunk.length;
      if (receivedBytes > maxBytes) throw tooLarge();
      if (spool && !file && receivedBytes > INLINE_JSON_BYTES) {
        stage = "spool_open";
        directory = await mkdtemp(join(tmpdir(), "lct-upload-"));
        file = await open(join(directory, "body.json"), "wx", 0o600);
        stage = "spool_write";
        let position = 0;
        for (const previousChunk of chunks) {
          await writeChunk(file, previousChunk, position);
          position += previousChunk.length;
        }
        chunks.length = 0;
      }
      if (file) {
        stage = "spool_write";
        await writeChunk(file, chunk, receivedBytes - chunk.length);
      } else chunks.push(chunk);
      stage = "read_body";
    }
    stage = "parse_body";
    if (!file) return parseBody(Buffer.concat(chunks));
    stage = "spool_close";
    await file.close();
    file = null;
    stage = "parse_body";
    try {
      return validate(
        await uploadProcessor({ path: join(directory, "body.json") }),
      );
    } catch (error) {
      if (error.code === "INVALID_JSON")
        throw new RequestBodyError("INVALID_JSON", "Invalid JSON");
      throw error;
    }
  } catch (error) {
    error.stage ??= stage;
    throw error;
  } finally {
    // 정리 실패가 본래의 업로드 결과를 덮어쓰지 않도록 한다.
    if (file) await file.close().catch(() => {});
    if (directory)
      await rm(directory, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      }).catch(() => {});
  }
}
