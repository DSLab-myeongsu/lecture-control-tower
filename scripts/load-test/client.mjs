import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";

const require = createRequire(
  new URL("../../server/package.json", import.meta.url),
);
const WebSocket = require("ws");
const timeoutMs = 15000;
const dashboardId = randomUUID();

export class LoadClient {
  constructor({ base, runId, accessCode, metrics, signal }) {
    Object.assign(this, { base, runId, accessCode, metrics, signal });
    this.sockets = new Set();
  }
  async request(
    name,
    path,
    {
      method = "GET",
      body,
      headers = {},
      expected = 200,
      text = false,
      signal = this.signal,
    } = {},
  ) {
    return this.metrics.measure(name, async () => {
      const response = await fetch(this.base + path, {
        method,
        body,
        headers,
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
      const content = await response.text();
      if (response.status !== expected) {
        let reason = "";
        try {
          reason = JSON.parse(content).code ?? JSON.parse(content).error ?? "";
        } catch {
          /* HTML 오류 응답 */
        }
        throw Error(
          `HTTP ${response.status}${reason ? " " + String(reason).slice(0, 100) : ""}`,
        );
      }
      return text ? content : JSON.parse(content);
    });
  }
  dashboard(action, body) {
    return this.request("조교/" + action, "/api/dashboard/" + action, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        action === "error-analysis"
          ? body
          : {
              id: randomUUID(),
              clientId: dashboardId,
              runId: this.runId,
              body,
            },
      ),
    });
  }
  get(path, name = "대시보드 조회") {
    return this.request(name, "/api/dashboard/" + path);
  }
  packet(student, body) {
    return {
      id: randomUUID(),
      clientId: student.clientId,
      runId: this.runId,
      body: { seatId: student.seatId, clientId: student.clientId, ...body },
    };
  }
  headers(student, token = student.chromeToken, editor = false) {
    return {
      "X-LCT-Seat-Id": student.seatId,
      "X-LCT-Client-Id": student.clientId,
      "X-LCT-Run-Id": this.runId,
      Authorization: "Bearer " + token,
      ...(editor ? { "X-LCT-Host-Id": student.hostId } : {}),
    };
  }
  student(
    student,
    action,
    body = {},
    editor = false,
    token = undefined,
    signal = this.signal,
  ) {
    const headers =
      action === "connect"
        ? { "X-LCT-Access-Code": this.accessCode }
        : this.headers(
            student,
            token ?? (editor ? student.editorToken : student.chromeToken),
            editor,
          );
    return this.request("수강생/" + action, "/api/student/" + action, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(this.packet(student, body)),
      signal,
    });
  }
  // 실제 소켓 RPC 응답 ID와 요청을 대응시키고 타임아웃·종료 시 대기 작업을 해제한다.
  async socket(path, headers, name) {
    return this.metrics.measure(name, async () => {
      const socket = new WebSocket(this.base.replace(/^http/, "ws") + path, {
        headers,
        handshakeTimeout: timeoutMs,
      });
      this.sockets.add(socket);
      const pending = new Map();
      const state = {
        socket,
        alive: false,
        interrupted: false,
        received: 0,
        wake: 0,
      };
      socket.on("message", (raw) => {
        let message;
        try {
          message = JSON.parse(raw.toString());
        } catch {
          return;
        }
        state.received++;
        if (message.event === "wake") state.wake++;
        if (message.event !== "rpc:result") return;
        const job = pending.get(message.requestId);
        if (!job) return;
        if (message.status >= 200 && message.status < 300)
          job.resolve(message.data);
        else
          job.reject(
            Error(
              `WS ${message.status} ${message.data?.code ?? message.data?.error ?? ""}`.slice(
                0,
                120,
              ),
            ),
          );
      });
      socket.on("error", () => {});
      socket.on("close", () => {
        if (state.alive) state.interrupted = true;
        state.alive = false;
        this.sockets.delete(socket);
        for (const job of pending.values())
          job.reject(Error("WebSocket 연결 종료"));
      });
      try {
        await new Promise((resolve, reject) => {
          socket.once("open", resolve);
          socket.once("error", reject);
          socket.once("close", () => reject(Error("WebSocket 연결 종료")));
        });
      } catch (error) {
        socket.terminate();
        throw error;
      }
      state.alive = true;
      state.rpc = (student, action, body = {}) =>
        this.metrics.measure(
          "WS/" + action,
          () =>
            new Promise((resolve, reject) => {
              if (!state.alive) return reject(Error("WebSocket 연결 종료"));
              if (this.signal.aborted) return reject(Error("테스트 중단"));
              const requestId = randomUUID();
              const finish = (callback, value) => {
                clearTimeout(timer);
                pending.delete(requestId);
                this.signal.removeEventListener("abort", abort);
                callback(value);
              };
              const abort = () => finish(reject, Error("테스트 중단"));
              const timer = setTimeout(
                () => finish(reject, Error("WebSocket 응답 시간 초과")),
                timeoutMs,
              );
              this.signal.addEventListener("abort", abort, { once: true });
              pending.set(requestId, {
                resolve: (value) => finish(resolve, value),
                reject: (error) => finish(reject, error),
              });
              socket.send(
                JSON.stringify({
                  event: "rpc",
                  requestId,
                  action,
                  packet: this.packet(student, body),
                }),
                (error) => {
                  if (error) finish(reject, error);
                },
              );
            }),
        );
      return state;
    });
  }
  close() {
    for (const socket of this.sockets) socket.terminate();
  }
}
