const { randomUUID } = require("node:crypto");
const SERVER_SHUTDOWN_CLOSE_CODE = 4001;
const SERVER_SHUTDOWN_CLOSE_REASON = "SERVER_SHUTDOWN";
const actions = new Set([
  "heartbeat",
  "agent:result",
  "screen-share/start",
  "screen-share/stop",
  "screen-share/dismiss",
  "screen-share/signal",
]);
const dispatchers = new WeakMap();

function isServerShutdownClose(code, reason) {
  const reasonText =
    typeof Buffer !== "undefined" && Buffer.isBuffer(reason)
      ? reason.toString("utf8")
      : String(reason ?? "");
  return (
    code === SERVER_SHUTDOWN_CLOSE_CODE ||
    reasonText === SERVER_SHUTDOWN_CLOSE_REASON ||
    code === 1001 ||
    /server shutting down/i.test(reasonText)
  );
}

function getSocketPending(socket) {
  let state = dispatchers.get(socket);
  if (state) return state;
  const pending = new Map();
  const onMessage = (bytes) => {
    let message;
    try {
      message = JSON.parse(bytes.toString());
    } catch {
      return;
    }
    if (message?.event !== "rpc:result" || !message.requestId) return;
    const handler = pending.get(message.requestId);
    if (handler) handler(message);
  };
  const detach = () => {
    if (dispatchers.get(socket) !== state) return;
    dispatchers.delete(socket);
    socket.off("message", onMessage);
    socket.off("close", onClose);
  };
  const onClose = (code, reason) => {
    detach();
    const serverShutdown = isServerShutdownClose(code, reason);
    for (const handler of [...pending.values()])
      handler(null, { serverShutdown });
    pending.clear();
  };
  socket.on("message", onMessage);
  socket.once("close", onClose);
  state = { pending, onMessage, onClose, detach };
  dispatchers.set(socket, state);
  return state;
}

function requestRealtime(socket, action, packet, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const requestId = randomUUID();
    const { pending, detach } = getSocketPending(socket);
    const fail = (options = {}) => {
      finish(
        Object.assign(
          Error(
            options.serverShutdown
              ? "Server shutting down"
              : "Realtime response unavailable",
          ),
          {
            code: options.serverShutdown ? "SERVER_SHUTDOWN" : "ETIMEDOUT",
            ...(options.serverShutdown ? { serverShutdown: true } : {}),
          },
        ),
      );
    };
    const abort = () => finish(signal.reason ?? Error("Aborted"));
    const receive = (message, closeInfo) => {
      if (!message) {
        fail(closeInfo);
        return;
      }
      finish(null, {
        status: message.status,
        ok: message.status >= 200 && message.status < 300,
        retryAfter: message.retryAfter,
        httpRequired:
          message.status === 413 &&
          message.data?.code === "REALTIME_HTTP_REQUIRED",
        json: async () => message.data,
      });
    };
    const timer = setTimeout(fail, timeoutMs);
    function finish(error, response) {
      clearTimeout(timer);
      pending.delete(requestId);
      if (pending.size === 0) detach();
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(response);
    }
    pending.set(requestId, receive);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) return abort();
    try {
      const frame =
        typeof packet === "string"
          ? `{"event":"rpc","requestId":${JSON.stringify(requestId)},"action":${JSON.stringify(action)},"packet":${packet}}`
          : JSON.stringify({
              event: "rpc",
              requestId,
              action,
              packet,
            });
      socket.send(frame, (error) => {
        if (error) fail();
      });
    } catch {
      fail();
    }
  });
}
module.exports = {
  actions,
  requestRealtime,
  SERVER_SHUTDOWN_CLOSE_CODE,
  SERVER_SHUTDOWN_CLOSE_REASON,
  isServerShutdownClose,
};
