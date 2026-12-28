import { authenticatedRequest } from "./studentAuth.js";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import WebSocket from "ws";

// 실제 HTTP 및 WebSocket를 통해 업무 회귀 테스트를 수행한다.
export function makeClient(t, baseUrl, options = {}) {
  const clientId = randomUUID();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const request = options.ca
    ? (url, init) =>
        new Promise((resolve, reject) => {
          const incoming = httpsRequest(
            url,
            {
              ...init,
              ca: options.ca,
              servername: "localhost",
              rejectUnauthorized: true,
            },
            (response) =>
              resolve(
                new Response(Readable.toWeb(response), {
                  status: response.statusCode,
                  headers: response.headers,
                }),
              ),
          );
          incoming.on("error", reject);
          incoming.end(init.body);
        })
    : fetch;
  let subscriptions = Promise.resolve();
  let dashboardRunId;
  async function post(route, body, headers = {}) {
    await subscriptions;
    return send(route, body, headers);
  }
  async function send(route, body, headers = {}) {
    const identity = route.startsWith("student/") ? body.clientId : clientId;
    const normalized = Buffer.isBuffer(body.frame)
      ? { ...body, frame: body.frame.toString("base64") }
      : body;
    const packet = [
      "dashboard/error-analysis",
      "dashboard/analysis-settings",
    ].includes(route)
      ? body
      : {
          id: randomUUID(),
          clientId: identity,
          ...(route.startsWith("dashboard/")
            ? { runId: dashboardRunId ?? body.runId }
            : {}),
          body: normalized,
        };
    const response = await authenticatedRequest(
      request,
      `${baseUrl}/api/${route}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...options.extraHeaders,
          ...headers,
        },
        body: JSON.stringify(packet),
        // AI 분석은 토큰 워커 초기화까지 기다리는 동기 요청이다.
        signal: AbortSignal.timeout(
          route === "dashboard/error-analysis" ? 30_000 : 10_000,
        ),
      },
    );
    const data = await response.json();
    return { status: response.status, data, body: data };
  }
  async function dashboard(onEvents) {
    const socket = new WebSocket(
      baseUrl.replace(/^http/, "ws") + "/api/dashboard/socket",
      {
        headers: options.extraHeaders,
        ca: options.ca,
        servername: options.ca ? "localhost" : undefined,
      },
    );
    t.after(() => socket.terminate());
    let screenSeat = null;
    const events = new EventEmitter();
    const all = new Set();
    events.onAny = (listener) => all.add(listener);
    let pendingScreenSubscribe = null;
    const sendScreenSubscribe = (seatId) => {
      const normalized = typeof seatId === "string" && seatId ? seatId : null;
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({ event: "screen:subscribe", seatId: normalized }),
        );
      } else {
        pendingScreenSubscribe = normalized;
      }
    };
    const originalEmit = events.emit.bind(events);
    events.emit = (event, payload) => {
      if (event === "screen:subscribe") {
        screenSeat = payload;
        sendScreenSubscribe(payload);
        return true;
      }
      return originalEmit(event, payload);
    };
    onEvents?.(events);
    await new Promise((resolve, reject) => {
      socket.on("error", reject);
      socket.on("unexpected-response", (_request, response) => {
        response.resume();
        socket.terminate();
        reject(Error(`WebSocket ${response.statusCode}`));
      });
      socket.once("open", () => {
        if (pendingScreenSubscribe !== null) {
          sendScreenSubscribe(pendingScreenSubscribe);
          pendingScreenSubscribe = null;
        }
        resolve();
      });
      socket.on("message", (bytes) =>
        setImmediate(() => {
          const { event: name, payload } = JSON.parse(bytes.toString());
          if (name === "server-run") dashboardRunId = payload.id;
          if (
            name === "screen:frame-available" &&
            screenSeat === payload.seatId
          ) {
            void request(
              `${baseUrl}/api/dashboard/screen-frame?seatId=${screenSeat}`,
              { headers: options.extraHeaders },
            )
              .then(async (response) => {
                const frame = await response.json();
                if (frame.frame)
                  originalEmit("screen:frame", {
                    ...frame,
                    frame: Buffer.from(frame.frame, "base64"),
                  });
              })
              .catch(() => {});
          }
          for (const listener of all) listener(name, payload);
          originalEmit(name, payload);
        }),
      );
    });
    return events;
  }
  return {
    post,
    dashboard,
    disconnectStudent() {
      /* heartbeat 중단으로 서버에서 만료된다. */
    },
  };
}
