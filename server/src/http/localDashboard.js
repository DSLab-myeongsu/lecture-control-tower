export function isLocalDashboardRequest(request) {
  const localAddress = /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/;
  const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
  if (
    !localAddress.test(request.socket.remoteAddress ?? "") ||
    !localHost.test(request.headers.host ?? "")
  )
    return false;
  // 로컬 주소로 전달된 외부 프록시 요청은 대시보드 요청으로 취급하지 않는다.
  if (
    [
      "forwarded",
      "x-forwarded-for",
      "x-forwarded-proto",
      "x-forwarded-host",
      "cf-connecting-ip",
      "cf-ray",
      "cf-visitor",
    ].some((header) => request.headers[header] !== undefined)
  )
    return false;
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  if (request.headers.origin) {
    try {
      const origin = new URL(request.headers.origin);
      if (
        !["http:", "https:"].includes(origin.protocol) ||
        origin.host.toLowerCase() !== request.headers.host.toLowerCase()
      )
        return false;
    } catch {
      return false;
    }
  }
  return true;
}
