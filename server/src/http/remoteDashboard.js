import { randomBytes, createHmac } from "node:crypto";
import {
  createAuthRateLimit,
  authenticationSource,
} from "../services/authRateLimit.js";
const accessAttempts = createAuthRateLimit();
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { matchesSecret } from "../services/studentAuth.js";
import { sendJson, readBinary } from "./json.js";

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
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
};

// HTTPS 전달 헤더는 루프백 원본에서만 신뢰하고, 학생 인증과 구분한다.
function validateDashboardRequest(request, response, isApi) {
  response.setHeader("Cache-Control", "private, no-store");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "same-origin");
  response.setHeader("X-Frame-Options", "DENY");
  if (
    request.socket.encrypted !== true &&
    (!loopback.test(request.socket.remoteAddress ?? "") ||
      request.headers["x-forwarded-proto"] !== "https")
  ) {
    sendJson(response, 403, { error: "HTTPS dashboard tunnel required" });
    return false;
  }

  // 쿠키 인증을 이용하므로 타 사이트에서 시작된 API 요청을 차단한다.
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

  return true;
}

// 서버 재실행 시 기존 인증 쿠키를 무효화한다.
const sessionKey = randomBytes(32);
const cookieName = "__Host-lct-dashboard";
const sessionToken = (accessCode) =>
  createHmac("sha256", sessionKey).update(accessCode).digest("hex");

function loginPage(response, status = 200, message = "") {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  });
  response.end(
    `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Application Name</title><style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#f6f4fa;color:#242238;font:14px/1.5 Pretendard,'Noto Sans KR',system-ui,sans-serif}main{box-sizing:border-box;width:min(400px,92vw);padding:32px;background:#fff;border:1px solid #dfd9ec;border-radius:12px;box-shadow:0 4px 14px #30234e0f}h1{font-size:22px;letter-spacing:-0.03em;margin:0 0 24px}label{display:block;font-size:14px;font-weight:600;margin-bottom:8px}input,button{box-sizing:border-box;width:100%;padding:12px;border-radius:10px;font:inherit}input{border:1px solid #dfd9ec;color:#242238}input:focus-visible,button:focus-visible{outline:2px solid #7959c9;outline-offset:2px}button{margin-top:16px;border:0;background:#5940a4;color:#fff;font-weight:600;cursor:pointer}button:hover{background:#44307f}p{color:#b91c1c;font-size:14px;margin:12px 0 0}</style><main><h1>조교 대시보드</h1><form method="post" action="/dashboard-login"><label for="accessCode">접속 코드</label><input id="accessCode" name="accessCode" type="password" required autofocus autocomplete="current-password"><button type="submit">접속</button>${message ? `<p role="alert">${message}</p>` : ""}</form></main></html>`,
  );
}

export async function loginRemoteDashboard(request, response, accessCode) {
  if (!validateDashboardRequest(request, response, false)) return;
  if (request.method !== "POST")
    return sendJson(response, 405, { error: "Method not allowed" });
  const source = authenticationSource(request, true);
  const retryAfter = accessAttempts.retryAfter(source);
  if (retryAfter) {
    response.setHeader("Retry-After", String(retryAfter));
    return loginPage(response, 429, "잠시 후 다시 시도하세요.");
  }
  const body = await readBinary(
    request,
    Math.max(8192, Buffer.byteLength(accessCode) * 3 + 64),
  );
  const submittedCode = new URLSearchParams(body.toString("utf8")).get(
    "accessCode",
  );
  if (!matchesSecret(submittedCode, accessCode)) {
    accessAttempts.fail(source);
    return loginPage(response, 401, "접속 코드가 올바르지 않습니다.");
  }
  response.writeHead(303, {
    Location: "/",
    "Set-Cookie": `${cookieName}=${sessionToken(accessCode)}; Path=/; Secure; HttpOnly; SameSite=Strict`,
  });
  response.end();
}

export function authorizeRemoteDashboard(request, response, accessCode, isApi) {
  if (!validateDashboardRequest(request, response, isApi)) return false;
  const token = (request.headers.cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${cookieName}=`))
    ?.slice(cookieName.length + 1);
  if (matchesSecret(token, sessionToken(accessCode))) return true;
  if (
    !isApi &&
    request.method === "GET" &&
    [
      "/",
      "/index.html",
      "/dashboard",
      "/dashboard/",
      "/dashboard/index.html",
    ].includes(new URL(request.url, "http://localhost").pathname)
  )
    loginPage(response);
  else sendJson(response, 401, { error: "Dashboard authentication required" });
  return false;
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
        : ["/favicon.svg", "/favicon.webp"].includes(pathname)
          ? pathname.slice(1)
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
