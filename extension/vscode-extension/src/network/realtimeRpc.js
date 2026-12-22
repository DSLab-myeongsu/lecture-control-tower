const { randomUUID } = require("node:crypto");
const actions = new Set([
  "heartbeat",
  "agent:result",
  "screen-share/start",
  "screen-share/stop",
  "screen-share/dismiss",
  "screen-share/signal",
]);
function requestRealtime(socket, action, packet, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const requestId = randomUUID();
    const fail = () => {
      finish(
        Object.assign(Error("Realtime response unavailable"), {
          code: "ETIMEDOUT",
        }),
      );
      if (socket.readyState === 1) socket.terminate();
    };
    const abort = () => finish(signal.reason ?? Error("Aborted"));
    const receive = (bytes) => {
      let message;
      try {
        message = JSON.parse(bytes.toString());
      } catch {
        return;
      }
      if (message.event === "rpc:result" && message.requestId === requestId)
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
      socket.off("message", receive);
      socket.off("close", fail);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve(response);
    }
    socket.on("message", receive);
    socket.once("close", fail);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) return abort();
    try {
      socket.send(
        JSON.stringify({
          event: "rpc",
          requestId,
          action,
          packet: JSON.parse(packet),
        }),
        (error) => {
          if (error) fail();
        },
      );
    } catch {
      fail();
    }
  });
}
module.exports = { actions, requestRealtime };
