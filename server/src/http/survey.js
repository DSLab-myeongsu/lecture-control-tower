import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { readBinary, sendJson } from "./json.js";
import { COURSE_BY_SLUG } from "../survey/questions.js";

const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));
const surveyDatabase = fileURLToPath(
  new URL("../../data/survey/responses.sqlite3", import.meta.url),
);
// 기존 설치의 설문 DB가 남아 있다면 새 DB를 생성하지 않고 기존 응답을 유지한다.
const legacyDatabases = [
  "backend/lecture-survey/survey/data/responses.sqlite3",
  "floating-client/survey/data/responses.sqlite3",
  "backend/lecture-survey/data/responses.sqlite3",
].map((relativePath) => resolvePath(projectRoot, relativePath));
const defaultDatabase =
  [surveyDatabase, ...legacyDatabases].find(existsSync) ?? surveyDatabase;

// 설문 처리 지연이 메인 HTTP/WebSocket 통신에 영향을 주지 않도록 분리한다.
function runSurveyWorker(packet) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("../survey/worker.js", import.meta.url), {
      workerData: packet,
    });
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) {
        void worker.terminate();
        reject(error);
      } else resolve(value);
    };
    const timeout = setTimeout(
      () => finish(new Error("Survey timeout")),
      15000,
    );
    worker.once("message", (result) => finish(null, result));
    worker.once("error", (error) => finish(error));
    worker.once("exit", () => finish(new Error("Survey processing failed")));
  });
}

export function createSurveyHandler({ database = defaultDatabase } = {}) {
  let active = 0;
  return async (request, response, pathname, admin) => {
    if (!["GET", "HEAD", "POST"].includes(request.method))
      return sendJson(response, 405, { error: "Method not allowed" });
    const slug = admin ? null : pathname.split("/")[2];
    if (!admin && !COURSE_BY_SLUG.has(slug))
      return sendJson(response, 404, { error: "Survey not found" });
    const prefix = admin ? "/survey-admin" : "/surveys/" + slug;
    if (active >= 8) return sendJson(response, 503, { error: "Survey busy" });
    active++;
    try {
      const body =
        request.method === "POST"
          ? await readBinary(request, 32768)
          : Buffer.alloc(0);
      const query = new URL(request.url, "http://localhost").search;
      const result = await runSurveyWorker({
        database: resolvePath(database),
        course: slug,
        prefix,
        path: (pathname.slice(prefix.length) || "/") + query,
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
    } catch (error) {
      if (!response.destroyed && !response.headersSent)
        sendJson(response, error.status || 503, {
          error: "Survey processing failed",
        });
    } finally {
      active--;
    }
  };
}
