// 기존 업무 라우터의 인증, 검증 및 중복 방지 정책을 그대로 재사용한다.
export const realtimeActions = {
  student: new Set([
    "heartbeat",
    "chrome/state",
    "chrome/screen-share/request",
    "chrome/screen-share/dismiss",
    "chrome/screen-share/start",
    "chrome/screen-share/signal",
    "chrome/screen-share/stop",
    "chrome/screen-share/cancel",
    "chrome/signal",
    "chrome/disconnect",
    "disconnect",
    "agent:result",
    "help-request",
    "help-cancel",
    "questions/send",
    "questions/list",
    "screen-share/start",
    "screen-share/stop",
    "screen-share/dismiss",
    "screen-share/signal",
  ]),
  // 대시보드는 실시간 제어·화면 공유 시그널링만 WS RPC로 전송하고 일반 CRUD는 HTTP를 사용한다.
  dashboard: new Set(["screen-share/request", "screen-share/signal", "ping"]),
};

function sanitizeUpgradeHeaders(rawHeaders = {}) {
  const filtered = {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    const key = name.toLowerCase();
    if (
      key === "upgrade" ||
      key === "connection" ||
      key.startsWith("sec-websocket-")
    )
      continue;
    filtered[key] = value;
  }
  return filtered;
}

export async function dispatchRealtimeAction(
  route,
  upgrade,
  mode,
  role,
  message,
) {
  if (
    !realtimeActions[role].has(message.action) ||
    !message.packet ||
    typeof message.packet !== "object"
  )
    return { status: 400, data: { error: "Invalid realtime action" } };
  const needsByteSize =
    message.action === "help-request" ||
    message.action === "questions/send" ||
    message.action === "agent:result" ||
    message.action.endsWith("screen-share/signal");
  const contentLength = needsByteSize
    ? Buffer.byteLength(JSON.stringify(message.packet))
    : 0;
  const request = {
    method: "POST",
    url: `/api/${role}/${message.action}`,
    socket: upgrade.socket,
    complete: true,
    lctPreParsedPacket: message.packet,
    headers: {
      ...sanitizeUpgradeHeaders(upgrade.headers),
      "content-type": "application/json",
      ...(needsByteSize ? { "content-length": String(contentLength) } : {}),
    },
    destroy() {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify(message.packet));
    },
  };
  let status = 500,
    data = { error: "Missing response" },
    hasBody = false;
  const headers = {};
  const response = {
    headersSent: false,
    get destroyed() {
      return Boolean(upgrade.socket?.destroyed);
    },
    once(event, listener) {
      if (event === "close") upgrade.socket?.once?.("close", listener);
    },
    off(event, listener) {
      if (event === "close") upgrade.socket?.off?.("close", listener);
    },
    setHeader(name, value) {
      headers[name.toLowerCase()] = value;
    },
    writeHead(code, values = {}) {
      status = code;
      this.headersSent = true;
      for (const [name, value] of Object.entries(values))
        this.setHeader(name, value);
    },
    lctEndJson(body) {
      hasBody = true;
      data = body;
    },
    end(body) {
      if (!body) {
        if (this.headersSent && status >= 200 && status < 300) data = null;
        return;
      }
      hasBody = true;
      try {
        data = JSON.parse(body);
      } catch {
        data = { error: typeof body === "string" ? body : "Invalid response" };
      }
    },
  };
  await route(request, response, mode);
  if (!hasBody && response.headersSent && status === 204) data = null;
  return {
    status,
    data,
    retryAfter: headers["retry-after"] ?? null,
    errorCode: response.lctErrorCode ?? null,
  };
}
