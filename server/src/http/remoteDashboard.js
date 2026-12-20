import {
  createAuthRateLimit,
  authenticationSource,
} from "../services/authRateLimit.js";
const accessAttempts = createAuthRateLimit();
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { matchesSecret } from "../services/studentAuth.js";
import { sendJson } from "./json.js";

const loopback = /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/;
const defaultDist = fileURLToPath(
  new URL("../../../dashboard/dist/", import.meta.url),
);
const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

// 전용 루프백 리스너에서만 HTTPS 전달 헤더를 신뢰하고, 학생 인증과 구분한다.
export function authorizeRemoteDashboard(request, response, accessCode, isApi) {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Frame-Options", "DENY");
  if (
    !loopback.test(request.socket.remoteAddress ?? "") ||
    request.headers["x-forwarded-proto"] !== "https"
  ) {
    sendJson(response, 403, { error: "HTTPS dashboard tunnel required" });
    return false;
  }

  // 브라우저의 Basic 인증을 이용하므로 타 사이트에서 시작된 API 요청을 차단한다.
  const origin = request.headers.origin;
  const fetchSite = request.headers["sec-fetch-site"];
  const expectedOrigin = `https://${request.headers.host}`;
  if (
    (origin !== undefined && origin !== expectedOrigin) ||
    (isApi && fetchSite && !["same-origin", "none"].includes(fetchSite)) ||
    (!["GET", "HEAD"].includes(request.method) && origin !== expectedOrigin)
  ) {
    sendJson(response, 403, {
      error: "Cross-origin dashboard request rejected",
    });
    return false;
  }

  const encoded = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(
    request.headers.authorization ?? "",
  )?.[1];
  const credentials = encoded
    ? Buffer.from(encoded, "base64").toString("utf8")
    : "";
  const source = authenticationSource(request, true);
  const retryAfter = accessAttempts.retryAfter(source);
  if (retryAfter) {
    response.setHeader("Retry-After", String(retryAfter));
    sendJson(response, 429, { error: "Too many authentication attempts" });
    return false;
  }
  if (
    !credentials.startsWith("ta:") ||
    !matchesSecret(credentials.slice(3), accessCode)
  ) {
    accessAttempts.fail(source);
    response.setHeader(
      "WWW-Authenticate",
      'Basic realm="Lecture Control Tower TA", charset="UTF-8"',
    );
    sendJson(response, 401, { error: "Dashboard authentication required" });
    return false;
  }
  return true;
}

// Vite 빌드 결과만 제공한다. 소스, .env, 로그 및 학생 데이터 디렉터리는 정적 경로에 포함하지 않는다.
export function createRemoteDashboardSite(distDirectory = defaultDist) {
  const dist = resolve(distDirectory);
  return async (request, response, pathname) => {
    if (!["GET", "HEAD"].includes(request.method))
      return sendJson(response, 405, { error: "Method not allowed" });
    const relativePath =
      pathname === "/" || pathname === "/index.html"
        ? "index.html"
        : pathname === "/favicon.svg"
          ? "favicon.svg"
          : /^\/assets\/[A-Za-z0-9_-]+\.[A-Za-z0-9]+$/.test(pathname)
            ? pathname.slice(1)
            : null;
    if (!relativePath) return sendJson(response, 404, { error: "Not found" });
    const contentType =
      mimeTypes[relativePath.slice(relativePath.lastIndexOf("."))];
    if (!contentType) return sendJson(response, 404, { error: "Not found" });
    try {
      const filePath = resolve(dist, relativePath);
      const metadata = await stat(filePath);
      if (!metadata.isFile())
        return sendJson(response, 404, { error: "Not found" });
      const bytes = await readFile(filePath);
      response.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": bytes.length,
      });
      response.end(request.method === "HEAD" ? undefined : bytes);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return sendJson(response, relativePath === "index.html" ? 503 : 404, {
        error:
          relativePath === "index.html"
            ? "Dashboard build missing: run npm run build in dashboard"
            : "Not found",
      });
    }
  };
}
