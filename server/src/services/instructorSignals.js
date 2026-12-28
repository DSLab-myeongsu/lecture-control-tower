import { randomBytes } from "node:crypto";
import { matchesSecret, bearerToken } from "./studentAuth.js";
import { createAuthRateLimit, authenticationSource } from "./authRateLimit.js";
import { readJson, sendJson } from "../http/json.js";

export function summarizeLectureSignals(students) {
  const counts = { green: 0, yellow: 0, red: 0 };
  for (const student of students.values()) {
    if (Object.hasOwn(counts, student.signal)) counts[student.signal]++;
  }
  return {
    counts,
    connected: students.size,
    responded: counts.green + counts.yellow + counts.red,
  };
}

export function createInstructorSignals(
  students,
  accessCode,
  selectedQuestions = () => [],
  {
    history = () => [],
    surveyResults = null,
    surveyRevision = () => undefined,
    complete = () => ({
      status: 503,
      error: "질문 처리 기능을 사용할 수 없습니다.",
    }),
    allowedExtensionIds: configuredExtensionIds = null,
    requireAllowlist = false,
    log = () => {},
  } = {},
) {
  // 강사 전용 세션 토큰: 로그인별로 발급하며 만료·상한을 두어 단일 고정 토큰 공유를 방지한다.
  const TOKEN_TTL_MS = 24 * 60 * 60_000;
  const MAX_TOKENS = 64;
  const issuedTokens = new Map();
  const attempts = createAuthRateLimit();
  let allowlistWarned = false;
  function pruneTokens(now = Date.now()) {
    for (const [value, expiresAt] of issuedTokens) {
      if (expiresAt <= now) issuedTokens.delete(value);
    }
  }
  function issueToken() {
    const now = Date.now();
    pruneTokens(now);
    const token = randomBytes(32).toString("base64url");
    while (issuedTokens.size >= MAX_TOKENS) {
      issuedTokens.delete(issuedTokens.keys().next().value);
    }
    issuedTokens.set(token, now + TOKEN_TTL_MS);
    return token;
  }
  const validToken = (value) => {
    if (!accessCode || typeof value !== "string" || !value) return false;
    const now = Date.now();
    pruneTokens(now);
    for (const issued of issuedTokens.keys()) {
      if (matchesSecret(value, issued)) return true;
    }
    return false;
  };
  const snapshot = () => ({
    ...summarizeLectureSignals(students),
    questions: selectedQuestions(),
    ...(surveyRevision() !== undefined
      ? { surveyRevision: surveyRevision() }
      : {}),
  });
  const allowedExtensionIds = new Set(
    Array.isArray(configuredExtensionIds)
      ? configuredExtensionIds
      : (process.env.INSTRUCTOR_EXTENSION_IDS ?? "")
          .split(",")
          .map((value) => value.trim())
          .filter((value) => /^[a-p]{32}$/.test(value)),
  );
  const extensionOrigin = (request) => {
    const match = /^chrome-extension:\/\/([a-p]{32})$/.exec(
      request.headers.origin ?? "",
    );
    if (!match) return false;
    if (!allowedExtensionIds.size) {
      if (!allowlistWarned) {
        allowlistWarned = true;
        log("warn", "instructor_extension_allowlist_missing");
      }
      return !requireAllowlist;
    }
    return allowedExtensionIds.has(match[1]);
  };

  async function handle(request, response, path, mode) {
    if (!accessCode || !["main", "tls", "tunnel"].includes(mode))
      return sendJson(response, 403, {
        error: "Instructor access unavailable",
        code: "INSTRUCTOR_DISABLED",
      });
    if (request.headers.origin && !extensionOrigin(request))
      return sendJson(response, 403, { error: "Origin rejected" });
    if (path === "/api/instructor/login" && request.method === "POST") {
      const source = authenticationSource(request, mode === "tunnel");
      const retry = attempts.retryAfter(source);
      if (retry) {
        response.setHeader("Retry-After", String(retry));
        return sendJson(response, 429, { error: "Try again later" });
      }
      let body;
      try {
        body = await readJson(
          request,
          Math.max(8192, Buffer.byteLength(accessCode) * 6 + 64),
        );
      } catch (error) {
        return sendJson(response, error.status ?? 400, {
          error: "Invalid request",
        });
      }
      if (!matchesSecret(body.accessCode, accessCode)) {
        attempts.fail(source);
        log("warn", "instructor_login_failed", { statusCode: 401 });
        return sendJson(response, 401, { error: "Invalid access code" });
      }
      attempts.reset(source);
      const token = issueToken();
      log("info", "instructor_login_succeeded");
      return sendJson(response, 200, { token });
    }
    if (path === "/api/instructor/signals" && request.method === "GET") {
      if (!validToken(bearerToken(request)))
        return sendJson(response, 401, {
          error: "Instructor authentication required",
          code: "INSTRUCTOR_AUTH_REQUIRED",
        });
      return sendJson(response, 200, snapshot());
    }
    if (path === "/api/instructor/survey-results" && request.method === "GET") {
      if (!validToken(bearerToken(request)))
        return sendJson(response, 401, {
          error: "Instructor authentication required",
          code: "INSTRUCTOR_AUTH_REQUIRED",
        });
      if (!surveyResults)
        return sendJson(response, 404, {
          error: "Survey unavailable",
          code: "SURVEY_UNAVAILABLE",
        });
      return await surveyResults(request, response, path);
    }
    if (
      (path === "/api/instructor/questions" && request.method === "GET") ||
      (path === "/api/instructor/questions/complete" &&
        request.method === "POST")
    ) {
      if (!validToken(bearerToken(request)))
        return sendJson(response, 401, {
          error: "Instructor authentication required",
          code: "INSTRUCTOR_AUTH_REQUIRED",
        });
      if (request.method === "GET")
        return sendJson(response, 200, { questions: history() });
      let body;
      try {
        body = await readJson(request, 4096);
      } catch (error) {
        return sendJson(response, error.status ?? 400, {
          error: "Invalid request",
        });
      }
      if (typeof body?.id !== "string" || body.id.length > 128)
        return sendJson(response, 400, { error: "질문을 선택하세요." });
      const result = complete(body.id, body.expectedRevision);
      if (!result.error && !result.replayed)
        log("info", "instructor_question_completed");
      return sendJson(
        response,
        result.status,
        result.error ? { error: result.error } : { ok: true },
      );
    }
    return sendJson(response, 404, { error: "Not found" });
  }

  function authorizeSocket(request) {
    if (!extensionOrigin(request)) return false;
    const [protocol, secret, ...extra] = (
      request.headers["sec-websocket-protocol"] ?? ""
    ).split(/,\s*/);
    return protocol === "lct-instructor" && !extra.length && validToken(secret);
  }

  return { handle, snapshot, authorizeSocket };
}
