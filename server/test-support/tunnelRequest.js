import { request } from "node:http";

// 실제 터널을 열지 않고 프록시가 전달하는 Host와 Origin을 그대로 재현한다.
export function tunnelRequest(
  url,
  { method = "GET", headers = {}, body } = {},
) {
  const payload = body instanceof URLSearchParams ? body.toString() : body;
  const requestHeaders = {
    ...(body instanceof URLSearchParams
      ? { "Content-Type": "application/x-www-form-urlencoded" }
      : {}),
    ...(payload !== undefined
      ? { "Content-Length": Buffer.byteLength(payload) }
      : {}),
    ...headers,
  };
  return new Promise((resolve, reject) => {
    const outgoing = request(
      url,
      { method, headers: requestHeaders },
      (incoming) => {
        const chunks = [];
        incoming.on("data", (chunk) => chunks.push(chunk));
        incoming.on("error", reject);
        incoming.on("end", () =>
          resolve(
            new Response(
              incoming.statusCode === 204 ? null : Buffer.concat(chunks),
              { status: incoming.statusCode, headers: incoming.headers },
            ),
          ),
        );
      },
    );
    outgoing.setTimeout(10_000, () =>
      outgoing.destroy(new Error("Tunnel test request timed out")),
    );
    outgoing.on("error", reject);
    outgoing.end(payload);
  });
}
