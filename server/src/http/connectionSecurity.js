import { isLocalDashboardRequest } from "./localDashboard.js";

const loopback = /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/;

function headerText(value) {
  if (Array.isArray(value)) return value.join(",");
  return typeof value === "string" ? value : null;
}

function isWebSocketUpgrade(request) {
  const upgrade = headerText(request.headers?.upgrade);
  return typeof upgrade === "string" && upgrade.trim().toLowerCase() === "websocket";
}

function isHttpsToken(token, allowWss) {
  const normalized = token.trim().toLowerCase();
  return normalized === "https" || (allowWss && normalized === "wss");
}

// X-Forwarded-Proto는 대소문자, 공백, 다중 홉 값을 정규화하되 모든 홉이 HTTPS일 때만 허용한다.
function parseForwardedProto(value, allowWss) {
  const text = headerText(value);
  if (text === null) return null;
  const tokens = text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (tokens.length === 0) return "non-https";
  return tokens.every((token) => isHttpsToken(token, allowWss))
    ? "https"
    : "non-https";
}

// Cloudflare Named Tunnel은 Cf-Visitor JSON 헤더({"scheme":"https"})로 원본 HTTPS 여부를 전달한다.
function parseCfVisitorScheme(value) {
  const text = headerText(value);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text);
    const scheme =
      typeof parsed?.scheme === "string"
        ? parsed.scheme.trim().toLowerCase()
        : "";
    return scheme === "https" ? "https" : "non-https";
  } catch {
    return "non-https";
  }
}

// RFC 7239 Forwarded 헤더의 proto 지시자를 검증한다.
function parseRfcForwardedProto(value, allowWss) {
  const text = headerText(value);
  if (text === null) return null;
  const entries = text.split(",");
  const protos = [];
  for (const entry of entries) {
    for (const param of entry.split(";")) {
      const match = /^\s*proto\s*=\s*"?([^"\s;]+)"?\s*$/i.exec(param);
      if (match) protos.push(match[1]);
    }
  }
  if (protos.length === 0) return null;
  return protos.every((token) => isHttpsToken(token, allowWss))
    ? "https"
    : "non-https";
}

function forwardedProtoIndicators(request) {
  const headers = request.headers ?? {};
  const allowWss = isWebSocketUpgrade(request);
  return [
    parseForwardedProto(headers["x-forwarded-proto"], allowWss),
    parseCfVisitorScheme(headers["cf-visitor"]),
    parseRfcForwardedProto(headers.forwarded, allowWss),
  ].filter((result) => result !== null);
}

export function isTrustedTunnelHttps(request) {
  if (!loopback.test(request.socket?.remoteAddress ?? "")) return false;
  const indicators = forwardedProtoIndicators(request);
  return (
    indicators.length > 0 && indicators.every((result) => result === "https")
  );
}

// 로컬 HTTPS 역방향 프록시의 전달 요청은 직접 로컬 접속과 구분한다.
export function connectionMode(request, allowExternalHttp = false) {
  const headers = { ...request.headers };
  delete headers.origin;
  delete headers["sec-fetch-site"];
  if (isLocalDashboardRequest({ socket: request.socket, headers }))
    return "main";
  if (request.socket.encrypted === true) return "tls";
  if (isTrustedTunnelHttps(request)) return "tunnel";
  if (allowExternalHttp && forwardedProtoIndicators(request).length === 0)
    return "external";
  return null;
}
