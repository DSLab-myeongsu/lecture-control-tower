import { randomBytes, createHmac } from "node:crypto";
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

export function createInstructorSignals(students, accessCode) {
  // 서버 실행마다 별도의 읽기 전용 인증 토큰 발급
  const token = createHmac("sha256", randomBytes(32))
    .update("instructor-signals")
    .digest("base64url");
  const attempts = createAuthRateLimit();
  const validToken = (value) =>
    Boolean(accessCode && matchesSecret(value, token));
  const snapshot = () => summarizeLectureSignals(students);
  const extensionOrigin = (request) =>
    /^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.origin ?? "");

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
        return sendJson(response, 401, { error: "Invalid access code" });
      }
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
