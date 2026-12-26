import { randomBytes } from "node:crypto";
import { readJson, RequestBodyError, sendJson } from "./json.js";
import { reportPort } from "./reports.js";

export const HANDOUTS_PATH = "/handouts";

// 리포트와 요약본은 미리 만들어 두지만, 없으면 PDF 생성을 기다린다.
const REQUEST_TIMEOUT_MS = 60_000;
const LINK_LIFETIME_MS = 60_000;
const SUBMISSION_ID = /^[A-Za-z0-9_-]{32}$/;
const UNAVAILABLE =
  "지금은 추가 자료를 받을 수 없습니다. 잠시 후 다시 시도해 주세요.";

// 강의 후 설문을 제출한 수강생에게 리포트나 요약본 PDF를 전달한다.
export function createHandoutsHandler({
  port = reportPort(),
  linkLifetimeMs = LINK_LIFETIME_MS,
} = {}) {
  // 임시 주소별 PDF. 설문 제출 번호는 방문 기록에 남지 않도록 주소에 넣지 않는다.
  const links = new Map();

  function keep(evaluation, pdf, disposition) {
    // 버튼을 여러 번 눌러도 수강생마다 PDF를 하나만 보관한다.
    for (const [key, link] of links)
      if (link.evaluation === evaluation) remove(key);
    const key = randomBytes(32).toString("base64url");
    const timer = setTimeout(() => links.delete(key), linkLifetimeMs);
    timer.unref();
    links.set(key, { evaluation, pdf, disposition, timer });
    return `${HANDOUTS_PATH}/${key}`;
  }

  function remove(key) {
    clearTimeout(links.get(key)?.timer);
    links.delete(key);
  }

  async function prepare(request, response) {
    const { submission, evaluation } = await readJson(request, 1000);
    if (!SUBMISSION_ID.test(evaluation))
      return sendJson(response, 403, {
        error: "강의 후 설문조사에 먼저 참여해 주세요.",
      });
    let answer;
    try {
      answer = await fetch(`http://127.0.0.1:${port}/handout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          submission: SUBMISSION_ID.test(submission) ? submission : "",
          evaluation,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      // 403에만 수강생에게 표시할 안내가 들어 있다.
      if (answer.status === 403)
        return sendJson(response, 403, { error: (await answer.json()).error });
      if (!answer.ok) throw new Error("Handout failed");
      const pdf = Buffer.from(await answer.arrayBuffer());
      const disposition = answer.headers.get("content-disposition");
      return sendJson(response, 200, {
        path: keep(evaluation, pdf, disposition),
      });
    } catch {
      return sendJson(response, 503, { error: UNAVAILABLE });
    }
  }

  function download(response, key) {
    const link = links.get(key);
    if (!link) {
      response.writeHead(404, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      });
      return response.end(
        "주소가 만료되었습니다. 추가 자료 다운받기 버튼을 다시 눌러 주세요.",
      );
    }
    response.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Length": link.pdf.length,
      "Content-Disposition": link.disposition ?? "attachment",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    return response.end(link.pdf);
  }

  return async (request, response, path) => {
    if (request.method === "GET")
      return download(response, path.slice(HANDOUTS_PATH.length + 1));
    if (request.method !== "POST" || path !== HANDOUTS_PATH)
      return sendJson(response, 405, { error: "Method not allowed" });
    try {
      return await prepare(request, response);
    } catch (error) {
      if (!(error instanceof RequestBodyError)) throw error;
      return sendJson(response, error.status, { error: error.message });
    }
  };
}
