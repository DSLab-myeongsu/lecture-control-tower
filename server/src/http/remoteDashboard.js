import { randomBytes, createHmac } from "node:crypto";
import {
  createAuthRateLimit,
  authenticationSource,
} from "../services/authRateLimit.js";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { matchesSecret } from "../services/studentAuth.js";
import { sendJson, readBinary, RequestBodyError } from "./json.js";

const accessAttempts = createAuthRateLimit();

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
    sendJson(response, 403, {
      error: "HTTPS dashboard tunnel required",
      code: "DASHBOARD_HTTPS_REQUIRED",
    });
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
      code: "DASHBOARD_ORIGIN_REJECTED",
    });
    return false;
  }

  return true;
}

// 서버 재실행 시 기존 인증 쿠키를 무효화한다.
const sessionKey = randomBytes(32);
const cookieName = "__Host-lct-dashboard";
const sessionTokenCache = new Map();
const sessionToken = (accessCode) => {
  let cached = sessionTokenCache.get(accessCode);
  if (!cached) {
    cached = createHmac("sha256", sessionKey).update(accessCode).digest("hex");
    if (sessionTokenCache.size >= 32)
      sessionTokenCache.delete(sessionTokenCache.keys().next().value);
    sessionTokenCache.set(accessCode, cached);
  }
  return cached;
};

function loginPage(response, status = 200, message = "") {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  });
  response.end(
    `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Lecture Control Tower</title><style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#f6f4fa;color:#242238;font:14px/1.5 Pretendard,'Noto Sans KR',system-ui,sans-serif}main{box-sizing:border-box;width:min(400px,92vw);padding:32px;background:#fff;border:1px solid #dfd9ec;border-radius:12px;box-shadow:0 4px 14px #30234e0f}h1{font-size:22px;letter-spacing:-0.03em;margin:0 0 24px}label{display:block;font-size:14px;font-weight:600;margin-bottom:8px}input,button{box-sizing:border-box;width:100%;padding:12px;border-radius:10px;font:inherit}input{border:1px solid #dfd9ec;color:#242238}input:focus-visible,button:focus-visible{outline:2px solid #7959c9;outline-offset:2px}button{margin-top:16px;border:0;background:#5940a4;color:#fff;font-weight:600;cursor:pointer}button:hover{background:#44307f}p{color:#b91c1c;font-size:14px;margin:12px 0 0}</style><main><h1>조교 대시보드</h1><form method="post" action="/dashboard-login"><label for="accessCode">접속 코드</label><input id="accessCode" name="accessCode" type="password" required autofocus autocomplete="current-password"><button type="submit">접속</button>${message ? `<p role="alert">${message}</p>` : ""}</form></main></html>`,
  );
}

export async function loginRemoteDashboard(
  request,
  response,
  accessCode,
  mode = "tunnel",
  log = () => {},
) {
  if (!validateDashboardRequest(request, response, false)) return;
  if (request.method !== "POST")
    return sendJson(response, 405, { error: "Method not allowed" });
  const source = authenticationSource(request, mode === "tunnel");
  const retryAfter = accessAttempts.retryAfter(source);
  if (retryAfter) {
    response.setHeader("Retry-After", String(retryAfter));
    return loginPage(response, 429, "잠시 후 다시 시도하세요.");
  }
  let body;
  try {
    body = await readBinary(
      request,
      Math.max(8192, Buffer.byteLength(accessCode) * 3 + 64),
    );
  } catch (error) {
    if (error instanceof RequestBodyError) {
      return sendJson(response, error.status, {
        error: error.message,
        code: error.code,
      });
    }
    throw error;
  }
  const submittedCode = new URLSearchParams(body.toString("utf8")).get(
    "accessCode",
  );
  if (!matchesSecret(submittedCode, accessCode)) {
    accessAttempts.fail(source);
    log("warn", "dashboard_login_failed", { statusCode: 401 });
    return loginPage(response, 401, "접속 코드가 올바르지 않습니다.");
  }
  accessAttempts.reset(source);
  log("info", "dashboard_login_succeeded");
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
  else
    sendJson(response, 401, {
      error: "Dashboard authentication required",
      code: "DASHBOARD_AUTH_REQUIRED",
    });
  return false;
}

// Vite 빌드 결과만 제공한다. 소스, .env, 로그 및 학생 데이터 디렉터리는 정적 경로에 포함하지 않는다.
const MAX_STATIC_CACHE_ENTRIES = 64;
const MAX_STATIC_CACHE_BYTES = 16 * 1024 * 1024;

export function createRemoteDashboardSite(distDirectory = defaultDist) {
  const dist = resolve(distDirectory);
  const fileCache = new Map();
  let cachedBytes = 0;

  const getCachedFile = async (filePath, metadata) => {
    const version = `${metadata.size}:${metadata.mtimeMs}`;
    const cached = fileCache.get(filePath);
    if (cached && cached.version === version) return cached.bytes;
    const bytes = await readFile(filePath);
    if (cached) {
      cachedBytes -= cached.bytes.length;
      fileCache.delete(filePath);
    }
    if (bytes.length <= MAX_STATIC_CACHE_BYTES) {
      while (
        fileCache.size >= MAX_STATIC_CACHE_ENTRIES ||
        cachedBytes + bytes.length > MAX_STATIC_CACHE_BYTES
      ) {
        const oldestKey = fileCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = fileCache.get(oldestKey);
        fileCache.delete(oldestKey);
        if (oldest) cachedBytes -= oldest.bytes.length;
      }
      fileCache.set(filePath, { version, bytes });
      cachedBytes += bytes.length;
    }
    return bytes;
  };

  return async (request, response, pathname) => {
    if (!["GET", "HEAD"].includes(request.method))
      return sendJson(response, 405, { error: "Method not allowed" });
    const relativePath =
      pathname === "/" || pathname === "/index.html"
        ? "index.html"
        : ["/favicon.svg", "/favicon.webp"].includes(pathname)
          ? pathname.slice(1)
          : /^\/assets\/(?!.*\.\.)[A-Za-z0-9_.-]+\.[A-Za-z0-9]+$/.test(pathname)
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
      const bytes = await getCachedFile(filePath, metadata);
      const headers = {
        "Content-Type": contentType,
        "Content-Length": bytes.length,
      };
      if (relativePath === "index.html")
        headers["Content-Security-Policy"] =
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; font-src 'self' data:; frame-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";
      if (relativePath.startsWith("assets/"))
        headers["Cache-Control"] = "private, max-age=31536000, immutable";
      response.writeHead(200, headers);
      response.end(request.method === "HEAD" ? undefined : bytes);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return sendJson(response, relativePath === "index.html" ? 503 : 404, {
        error:
          relativePath === "index.html"
            ? "Dashboard build missing: run npm run build"
            : "Not found",
      });
    }
  };
}
