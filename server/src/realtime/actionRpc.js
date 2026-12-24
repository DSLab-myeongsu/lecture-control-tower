import { Readable } from "node:stream";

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
  dashboard: new Set([
    "seat-layout",
    "student-disconnect",
    "help-requests/start",
    "help-requests/requeue",
    "help-requests/complete",
    "help-requests/record",
    "help-requests/label",
    "questions/answer",
    "questions/tags",
    "questions/present",
    "screen-share/request",
    "screen-share/signal",
    "ping",
  ]),
};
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
  const bytes = Buffer.from(JSON.stringify(message.packet));
  const request = Readable.from([bytes]);
  Object.assign(request, {
    method: "POST",
    url: `/api/${role}/${message.action}`,
    socket: upgrade.socket,
    complete: true,
    headers: {
      ...upgrade.headers,
      "content-type": "application/json",
      "content-length": String(bytes.length),
    },
  });
  let status = 500,
    data = { error: "Missing response" };
  const headers = {};
  const response = {
    headersSent: false,
    destroyed: false,
    setHeader(name, value) {
      headers[name.toLowerCase()] = value;
    },
    writeHead(code, values = {}) {
      status = code;
      this.headersSent = true;
      for (const [name, value] of Object.entries(values))
        this.setHeader(name, value);
    },
    end(body) {
      if (body) data = JSON.parse(body);
    },
  };
  await route(request, response, mode);
  return { status, data, retryAfter: headers["retry-after"] ?? null };
}
