import { randomBytes } from "node:crypto";
import { authenticationSource } from "../services/authRateLimit.js";
import { createRequestSlotLimiter } from "./concurrencyLimit.js";
import { readBinary, readJson, RequestBodyError, sendJson } from "./json.js";
import { COURSE_BY_SLUG } from "../survey/questions.js";
import { validSeatIn } from "../survey/results.js";
import {
  thanks,
  withPrefix,
} from "../../../dashboard/src/features/seminarAdmin/survey/views.ts";
import { reportPort } from "./reports.js";

export const HANDOUTS_PATH = "/handouts";

// 리포트와 요약본은 미리 만들어 두지만, 없으면 PDF 생성(최대 90초)을 기다린다.
const REQUEST_TIMEOUT_MS = 110_000;
const LINK_LIFETIME_MS = 60_000;
const MAX_LINK_ENTRIES = 256;
const DEFAULT_HANDOUT_CACHE_MAX_BYTES = 128 * 1024 * 1024;
export function parseHandoutCacheMaxBytes(env = process.env) {
  const parsed = Number.parseInt(env?.HANDOUT_CACHE_MAX_BYTES ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 1024 * 1024
    ? parsed
    : DEFAULT_HANDOUT_CACHE_MAX_BYTES;
}
const MAX_CONCURRENT_PREPARES = 8;
const MAX_QUEUED_PREPARES = 256;
const PREPARE_QUEUE_TIMEOUT_MS = 15_000;
const RATE_WINDOW_MS = 60_000;
// 현장 강의장 공용 NAT(IP)에서 200명 규모 수강생이 동시에 내려받을 수 있도록
// 유효한 설문 제출 ID별 제한과 IP별 상한을 분리한다.
const MAX_PREPARES_PER_IP_WINDOW = 300;
const MAX_INVALID_PER_IP_WINDOW = 30;
const MAX_PREPARES_PER_EVALUATION_WINDOW = 10;
const MAX_RATE_KEYS = 1024;
const SUBMISSION_ID = /^[A-Za-z0-9_-]{32}$/;
const UNAVAILABLE =
  "지금은 추가 자료를 받을 수 없습니다. 잠시 후 다시 시도해 주세요.";

// 강의 후 설문의 제출 완료 화면에서 누른 버튼. 스크립트 없이 폼으로 요청한다.
const isForm = (request) =>
  /^application\/x-www-form-urlencoded\b/i.test(
    request.headers["content-type"] ?? "",
  );

// 성공하면 임시 주소로 이동해 내려받고, 실패하면 같은 화면에 안내와 버튼을 다시 표시한다.
function answerForm(response, course, fields) {
  return (status, { path, error }) => {
    if (path) {
      response.writeHead(303, { Location: path, "Cache-Control": "no-store" });
      return response.end();
    }
    response.writeHead(status, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    return response.end(
      withPrefix(
        thanks(course, true, {
          evaluationId: SUBMISSION_ID.test(fields.evaluation)
            ? fields.evaluation
            : "",
          surveyId: SUBMISSION_ID.test(fields.submission)
            ? fields.submission
            : "",
          onlineSeat: fields.seat,
          error,
        }),
        `/surveys/${course.slug}`,
      ),
    );
  };
}

// 강의 후 설문을 제출한 수강생에게 리포트나 요약본 PDF를 전달한다.
export function createHandoutsHandler({
  port = reportPort(),
  linkLifetimeMs = LINK_LIFETIME_MS,
  maxTotalBytes = parseHandoutCacheMaxBytes(),
  onError = () => {},
} = {}) {
  // 임시 주소별 PDF. 설문 제출 번호는 방문 기록에 남지 않도록 주소에 넣지 않는다.
  const links = new Map();
  const recentByIp = new Map();
  const recentInvalidByIp = new Map();
  const recentByEvaluation = new Map();
  const shutdown = new AbortController();
  const prepareSlots = createRequestSlotLimiter({
    maxActive: MAX_CONCURRENT_PREPARES,
    maxQueued: MAX_QUEUED_PREPARES,
    queueTimeoutMs: PREPARE_QUEUE_TIMEOUT_MS,
  });
  let totalBytes = 0;

  function consumeWindow(bucket, key, limit) {
    const now = Date.now();
    const cutoff = now - RATE_WINDOW_MS;
    const stamps = (bucket.get(key) ?? []).filter((ts) => ts > cutoff);
    if (stamps.length >= limit) {
      bucket.set(key, stamps);
      const retryAfter = Math.max(
        1,
        Math.ceil((stamps[0] + RATE_WINDOW_MS - now) / 1000),
      );
      return { allowed: false, retryAfter };
    }
    stamps.push(now);
    bucket.set(key, stamps);
    if (bucket.size > MAX_RATE_KEYS) {
      for (const [entryKey, entryStamps] of bucket) {
        if (!entryStamps.some((ts) => ts > cutoff)) bucket.delete(entryKey);
      }
      if (bucket.size > MAX_RATE_KEYS) {
        bucket.delete(bucket.keys().next().value);
      }
    }
    return { allowed: true, retryAfter: 0 };
  }

  function checkRateLimit(request, tunnel = false, evaluation = null) {
    const ip = authenticationSource(request, tunnel);
    if (!evaluation) {
      return consumeWindow(recentInvalidByIp, ip, MAX_INVALID_PER_IP_WINDOW);
    }
    const evalLimit = consumeWindow(
      recentByEvaluation,
      evaluation,
      MAX_PREPARES_PER_EVALUATION_WINDOW,
    );
    if (!evalLimit.allowed) return evalLimit;
    return consumeWindow(recentByIp, ip, MAX_PREPARES_PER_IP_WINDOW);
  }

  function keep(evaluation, pdf, disposition) {
    // 버튼을 여러 번 눌러도 수강생마다 PDF를 하나만 보관한다.
    for (const [key, link] of links)
      if (link.evaluation === evaluation) remove(key);
    while (
      links.size > 0 &&
      (links.size >= MAX_LINK_ENTRIES ||
        totalBytes + pdf.length > maxTotalBytes)
    ) {
      remove(links.keys().next().value);
    }
    const key = randomBytes(32).toString("base64url");
    const timer = setTimeout(() => remove(key), linkLifetimeMs);
    timer.unref();
    links.set(key, { evaluation, pdf, disposition, timer });
    totalBytes += pdf.length;
    return `${HANDOUTS_PATH}/${key}`;
  }

  function remove(key) {
    const existing = links.get(key);
    if (!existing) return;
    clearTimeout(existing.timer);
    totalBytes = Math.max(0, totalBytes - existing.pdf.length);
    links.delete(key);
  }

  async function prepare(
    request,
    response,
    { submission, evaluation },
    tunnel,
    answerWith,
  ) {
    if (response.destroyed) return;
    if (shutdown.signal.aborted)
      return answerWith(503, {
        error: UNAVAILABLE,
        code: "SERVER_CLOSING",
      });
    if (!SUBMISSION_ID.test(evaluation)) {
      const invalidLimit = checkRateLimit(request, tunnel, null);
      if (!invalidLimit.allowed) {
        response.setHeader("Retry-After", String(invalidLimit.retryAfter));
        return answerWith(429, { error: UNAVAILABLE });
      }
      return answerWith(403, {
        error: "강의 후 설문조사에 먼저 참여해 주세요.",
      });
    }
    const limit = checkRateLimit(request, tunnel, evaluation);
    if (!limit.allowed) {
      response.setHeader("Retry-After", String(limit.retryAfter));
      return answerWith(429, { error: UNAVAILABLE });
    }
    if (!(await prepareSlots.acquire(response))) {
      if (!response.destroyed && !response.headersSent) {
        response.setHeader("Retry-After", "2");
        return answerWith(503, { error: UNAVAILABLE });
      }
      return;
    }
    const clientCancellation = new AbortController();
    const cancel = () => clientCancellation.abort();
    response.once("close", cancel);
    const signal = AbortSignal.any([
      shutdown.signal,
      clientCancellation.signal,
      AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ]);
    try {
      const answer = await fetch(`http://127.0.0.1:${port}/handout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          submission: SUBMISSION_ID.test(submission) ? submission : "",
          evaluation,
        }),
        signal,
      });
      // 403에만 수강생에게 표시할 안내가 들어 있다.
      if (answer.status === 403) {
        let message = UNAVAILABLE;
        try {
          const payload = await answer.json();
          if (typeof payload?.error === "string" && payload.error.trim())
            message = payload.error;
        } catch {
          // 비JSON 403 응답에서도 503으로 전환하지 않고 403을 유지한다.
        }
        return answerWith(403, { error: message });
      }
      if (!answer.ok) {
        await answer.body?.cancel();
        throw new Error("Handout failed");
      }
      const declaredLength = Number(answer.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > maxTotalBytes) {
        await answer.body?.cancel();
        throw new Error("Handout PDF exceeds cache limit");
      }
      const chunks = [];
      let receivedBytes = 0;
      if (answer.body) {
        const reader = answer.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          receivedBytes += value.byteLength;
          if (receivedBytes > maxTotalBytes) {
            await reader.cancel();
            throw new Error("Handout PDF exceeds cache limit");
          }
          chunks.push(Buffer.from(value));
        }
      }
      signal.throwIfAborted();
      const pdf = Buffer.concat(chunks, receivedBytes);
      const disposition = answer.headers.get("content-disposition");
      return answerWith(200, {
        path: keep(evaluation, pdf, disposition),
      });
    } catch (error) {
      if (response.destroyed || clientCancellation.signal.aborted) return;
      if (shutdown.signal.aborted)
        return answerWith(503, {
          error: UNAVAILABLE,
          code: "SERVER_CLOSING",
        });
      try {
        onError(error, { statusCode: 503 });
      } catch {
        /* 로깅 오류가 응답 반환을 방해하지 않게 한다. */
      }
      return answerWith(503, { error: UNAVAILABLE });
    } finally {
      response.off("close", cancel);
      prepareSlots.release();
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

  async function handleHandout(request, response, path, mode = "") {
    if (request.method === "GET")
      return download(response, path.slice(HANDOUTS_PATH.length + 1));
    if (request.method !== "POST" || path !== HANDOUTS_PATH)
      return sendJson(response, 405, { error: "Method not allowed" });
    try {
      const tunnel = mode === "tunnel";
      if (!isForm(request))
        return await prepare(
          request,
          response,
          await readJson(request, 1000),
          tunnel,
          (status, body) => sendJson(response, status, body),
        );
      const form = new URLSearchParams(
        (await readBinary(request, 1000)).toString("utf8"),
      );
      const course = COURSE_BY_SLUG.get(form.get("course"));
      if (!course) return sendJson(response, 400, { error: "Invalid course" });
      const fields = {
        submission: form.get("submission") ?? "",
        evaluation: form.get("evaluation") ?? "",
        seat: validSeatIn(form.get("seat") ?? "", "online")
          ? form.get("seat")
          : "",
      };
      return await prepare(
        request,
        response,
        fields,
        tunnel,
        answerForm(response, course, fields),
      );
    } catch (error) {
      if (!(error instanceof RequestBodyError)) throw error;
      return sendJson(response, error.status, { error: error.message });
    }
  }

  handleHandout.close = () => {
    shutdown.abort();
    prepareSlots.close();
    for (const key of [...links.keys()]) remove(key);
    recentByIp.clear();
    recentInvalidByIp.clear();
    recentByEvaluation.clear();
  };

  return handleHandout;
}
