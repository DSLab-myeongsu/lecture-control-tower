import { onWorkerResult } from "../workerMessages.js";
import { Worker } from "node:worker_threads";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { readBinary, sendJson } from "./json.js";
import { COURSE_BY_SLUG } from "../survey/questions.js";
import { createRequestSlotLimiter } from "./concurrencyLimit.js";

const defaultDatabase = fileURLToPath(
  new URL("../../data/survey/responses.jsonl", import.meta.url),
);

const MAX_IDLE_WORKERS = 4;
const MAX_ACTIVE_REQUESTS = 4;
const MAX_QUEUED_REQUESTS = 512;
const QUEUE_TIMEOUT_MS = 15_000;
const WORKER_TIMEOUT_MS = 15000;

// 설문 처리 지연이 메인 HTTP/WebSocket 통신에 영향을 주지 않도록 분리하고,
// 워커를 풀링해 openSurveyStore() 캐시와 모듈 로드를 재사용한다.
export function createSurveyWorkerPool({
  createWorker = () =>
    new Worker(new URL("../survey/worker.js", import.meta.url)),
} = {}) {
  const idleWorkers = [];
  const idleCleanups = new WeakMap();
  const activeWorkers = new Set();
  let closed = false;

  function detachIdleWorker(worker) {
    const detach = idleCleanups.get(worker);
    if (detach) {
      idleCleanups.delete(worker);
      detach();
    }
  }

  function acquire() {
    while (idleWorkers.length > 0) {
      const worker = idleWorkers.pop();
      detachIdleWorker(worker);
      worker.ref();
      return worker;
    }
    return createWorker();
  }

  function release(worker) {
    if (closed || idleWorkers.length >= MAX_IDLE_WORKERS) {
      void worker.terminate().catch(() => {});
      return;
    }
    const onIdleFailure = () => {
      const index = idleWorkers.indexOf(worker);
      if (index === -1) return;
      idleWorkers.splice(index, 1);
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
    idleWorkers.push(worker);
  }

  function run(packet) {
    if (closed) return Promise.reject(new Error("Survey pool closed"));
    return new Promise((resolve, reject) => {
      let worker;
      try {
        worker = acquire();
      } catch (error) {
        reject(error);
        return;
      }
      activeWorkers.add(worker);
      let settled = false;
      const cleanup = () => {
        activeWorkers.delete(worker);
        removeResultListener();
        worker.off("error", onError);
        worker.off("exit", onExit);
        clearTimeout(timeout);
      };
      const finish = (error, value, reusable = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (reusable) release(worker);
        else void worker.terminate().catch(() => {});
        if (error) reject(error);
        else resolve(value);
      };
      const onMessage = (payload) => {
        if (payload && typeof payload === "object" && "ok" in payload) {
          if (payload.ok) finish(null, payload.result, true);
          else
            finish(
              Object.assign(
                new Error(payload.message || "Survey processing failed"),
                { status: payload.status },
              ),
              null,
              true,
            );
          return;
        }
        finish(null, payload, true);
      };
      const onError = (error) => finish(error, null, false);
      const onExit = () =>
        finish(new Error("Survey processing failed"), null, false);
      const removeResultListener = onWorkerResult(worker, onMessage);
      worker.once("error", onError);
      worker.once("exit", onExit);
      const timeout = setTimeout(
        () => finish(new Error("Survey timeout"), null, false),
        WORKER_TIMEOUT_MS,
      );
      timeout.unref?.();
      try {
        worker.postMessage(packet);
      } catch (error) {
        finish(error, null, false);
      }
    });
  }

  function close() {
    closed = true;
    while (idleWorkers.length > 0) {
      const worker = idleWorkers.pop();
      detachIdleWorker(worker);
      void worker.terminate().catch(() => {});
    }
    for (const worker of [...activeWorkers]) {
      activeWorkers.delete(worker);
      void worker.terminate().catch(() => {});
    }
  }

  return { run, close };
}

export function createSurveyHandler({
  database = defaultDatabase,
  currentRun = null,
  listRuns = () => [],
  getSeatRoster = () => null,
  onEvent = () => {},
  onError = () => {},
} = {}) {
  const pool = createSurveyWorkerPool();
  const slots = createRequestSlotLimiter({
    maxActive: MAX_ACTIVE_REQUESTS,
    maxQueued: MAX_QUEUED_REQUESTS,
    queueTimeoutMs: QUEUE_TIMEOUT_MS,
  });

  const handler = async (
    request,
    response,
    pathname,
    admin,
    readOnlyResults = false,
  ) => {
    if (!["GET", "HEAD", "POST"].includes(request.method))
      return sendJson(response, 405, { error: "Method not allowed" });
    const slug = admin ? null : pathname.split("/")[2];
    if (!admin && !COURSE_BY_SLUG.has(slug))
      return sendJson(response, 404, { error: "Survey not found" });
    const prefix = readOnlyResults
      ? "/api/instructor/survey-results"
      : admin
        ? "/survey-admin"
        : "/surveys/" + slug;
    if (!(await slots.acquire(response))) {
      if (!response.destroyed && !response.headersSent)
        return sendJson(response, 503, { error: "Survey busy" });
      return;
    }
    try {
      const body =
        request.method === "POST"
          ? await readBinary(request, 32768)
          : Buffer.alloc(0);
      const url = new URL(request.url, "http://localhost");
      const knownRuns = admin && !readOnlyResults ? listRuns() : [];
      const requestedRunId = readOnlyResults
        ? currentRun?.id
        : (url.searchParams.get("runId") ?? currentRun?.id);
      const seatRoster = admin
        ? getSeatRoster(requestedRunId, knownRuns)
        : null;
      const result = await pool.run({
        database: resolvePath(database),
        currentRun,
        knownRuns,
        seatRoster,
        readOnlyResults,
        course: slug,
        prefix,
        path: (pathname.slice(prefix.length) || "/") + url.search,
        method: request.method,
        body,
        headers: {
          "content-type": (request.headers["content-type"] || "").split(";")[0],
          host: request.headers.host,
          origin: request.headers.origin ?? "",
        },
      });
      const bytes = Buffer.from(result.body);
      if (bytes.length > 32 * 1024 * 1024)
        throw new Error("Survey response limit exceeded");
      response.writeHead(result.status, {
        ...result.headers,
        "Content-Length": bytes.length,
      });
      response.end(request.method === "HEAD" ? undefined : bytes);
      if (result.surveyEvent) {
        try {
          onEvent(result.surveyEvent);
        } catch {
          /* 실시간 알림 오류가 설문 응답 저장을 방해하지 않는다. */
        }
      }
    } catch (error) {
      try {
        onError(error, { admin, statusCode: error.status || 503 });
      } catch {
        /* 로깅 오류가 응답 반환을 방해하지 않게 한다. */
      }
      if (!response.destroyed && !response.headersSent)
        sendJson(response, error.status || 503, {
          error: "Survey processing failed",
        });
    } finally {
      slots.release();
    }
  };
  handler.close = () => {
    slots.close();
    pool.close();
  };
  return handler;
}
