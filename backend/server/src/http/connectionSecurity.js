import { isLocalDashboardRequest } from "./localDashboard.js";

const loopback = /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/;

// 로컬 HTTPS 역방향 프록시의 전달 요청은 직접 로컬 접속과 구분한다.
export function connectionMode(request, allowExternalHttp = false) {
  const headers = { ...request.headers };
  delete headers.origin;
  delete headers["sec-fetch-site"];
  if (isLocalDashboardRequest({ socket: request.socket, headers }))
    return "main";
  if (request.socket.encrypted === true) return "tls";
  if (
    loopback.test(request.socket.remoteAddress ?? "") &&
    request.headers["x-forwarded-proto"] === "https"
  )
    return "tunnel";
  if (allowExternalHttp && !request.headers["x-forwarded-proto"])
    return "external";
  return null;
}
