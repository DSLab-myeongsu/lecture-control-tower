import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { readBinary, sendJson } from "./json.js";

const pythonProject = fileURLToPath(
  new URL("../../../lecture-survey/", import.meta.url),
);
const surveyDatabase = fileURLToPath(
  new URL(
    "../../../lecture-survey/survey/data/responses.sqlite3",
    import.meta.url,
  ),
);
// 기존 설치의 응답 DB가 남아 있으면 그대로 사용한다.
const legacyDatabase = fileURLToPath(
  new URL("../../../lecture-survey/data/responses.sqlite3", import.meta.url),
);
const previousDatabase = fileURLToPath(
  new URL(
    "../../../../floating-client/survey/data/responses.sqlite3",
    import.meta.url,
  ),
);
const defaultDatabase =
  [surveyDatabase, previousDatabase, legacyDatabase].find(existsSync) ??
  surveyDatabase;
const courses = new Set(["data-intelligence", "ai-agents", "chatgpt"]);

// Python 설문 로직은 별도 HTTP 서버 없이 표준 입출력으로 호출한다.
function runSurveyWorker(packet) {
  return new Promise((resolve, reject) => {
    const worker = spawn(
      process.env.LCT_PYTHON ||
        (process.platform === "win32" ? "python" : "python3"),
      ["-X", "utf8", "-m", "survey.handler"],
      {
        cwd: pythonProject,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) {
        if (worker.exitCode === null && worker.signalCode === null)
          worker.kill();
        reject(error);
      } else resolve(result);
    };
    const timeout = setTimeout(
      () => finish(new Error("Survey timeout")),
      15000,
    );
    worker.on("error", (error) => finish(error));
    worker.stdin.on("error", (error) => finish(error));
    worker.stdout.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > 32 * 1024 * 1024)
        finish(new Error("Survey response limit exceeded"));
      else chunks.push(chunk);
    });
    worker.on("close", (code) => {
      if (code !== 0) return finish(new Error("Survey processing failed"));
      if (settled) return;
      try {
        finish(null, JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (error) {
        finish(error);
      }
    });
    worker.stdin.end(packet);
  });
}

export function createSurveyHandler({ database = defaultDatabase } = {}) {
  let active = 0;
  return async (request, response, pathname, admin) => {
    if (!["GET", "HEAD", "POST"].includes(request.method))
      return sendJson(response, 405, { error: "Method not allowed" });
    const slug = admin ? null : pathname.split("/")[2];
    if (!admin && !courses.has(slug))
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
      const packet = JSON.stringify({
        database: resolvePath(database),
        course: slug,
        prefix,
        path: (pathname.slice(prefix.length) || "/") + query,
        method: request.method,
        body: body.toString("base64"),
        headers: {
          "Content-Length": String(body.length),
          "Content-Type": (request.headers["content-type"] || "").split(";")[0],
          Host: request.headers.host,
          Origin: request.headers.origin ?? "",
        },
      });
      const result = await runSurveyWorker(packet);
      const bytes = Buffer.from(result.body, "base64");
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
