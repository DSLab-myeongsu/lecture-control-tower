import { dispatchRealtimeAction } from "./actionRpc.js";
import { STATUS_CODES } from "node:http";
import { bearerToken, validSession } from "../services/studentAuth.js";
import { editorExpired, editorMatches } from "../services/floating.js";
import { isLocalDashboardRequest } from "../http/localDashboard.js";
import { authorizeRemoteDashboard } from "../http/remoteDashboard.js";

// 의존성 설치 전에도 HTTP 대체 경로를 유지한다.
const WebSocketServer = await import("ws")
  .then((module) => module.WebSocketServer)
  .catch(() => null);

export function createRealtimeSockets({
  students,
  revokedClients,
  runId,
  dashboardAccessCode,
  transport,
  routeAction,
  adaptiveHeartbeat = true,
  log = () => {},
}) {
  const hub =
    WebSocketServer &&
    new WebSocketServer({
      noServer: true,
      maxPayload: 2 * 1024 * 1024 + 4096,
      perMessageDeflate: false,
    });
  if (!hub)
    log("warn", "websocket_unavailable", {
      fallback: "http_polling",
    });
  const dashboards = new Set();
  const studentSockets = new Map();
  let closed = false;

  function sendSerialized(socket, data) {
    if (socket.readyState !== 1) return;
    // 느린 수신자가 다음 전송까지 포함해 과도한 버퍼를 쌓지 않도록 한다.
    if (socket.bufferedAmount + Buffer.byteLength(data) > 4 * 1024 * 1024) {
      socket.terminate();
      return;
    }
    socket.send(data, (error) => {
      if (error) socket.terminate();
    });
  }

  function send(socket, message) {
    sendSerialized(socket, JSON.stringify(message));
  }

  function validStudentSocket(student, entry) {
    return (
      students.get(student.seatId) === student &&
      !revokedClients.has(student.clientId) &&
      (student.floating
        ? !editorExpired(student) &&
          editorMatches(student, entry.token, entry.hostId, { touch: false })
        : validSession(student, entry.token) &&
          (!student.extensionHostId ||
            student.extensionHostId === entry.hostId))
    );
  }

  function attach(listener, mode) {
    if (!listener || !hub) return;
    listener.on("upgrade", (request, socket, head) => {
      socket.on("error", () => socket.destroy());
      const reject = () =>
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      if (closed) return reject();
      let path;
      try {
        path = new URL(request.url, "http://localhost").pathname;
      } catch {
        socket.destroy();
        return;
      }
      let student, token;
      if (path === "/api/dashboard/socket") {
        if (mode === "main") {
          if (!isLocalDashboardRequest(request)) return reject();
        } else if (mode === "dashboard") {
          // HTTP API의 인증과 Origin 검증을 Upgrade에도 적용한다.
          const headers = {};
          let status = 403;
          const response = {
            setHeader(name, value) {
              headers[name] = value;
            },
            writeHead(code, values) {
              status = code;
              Object.assign(headers, values);
            },
            end(body) {
              const lines = Object.entries({
                ...headers,
                Connection: "close",
                "Content-Length": Buffer.byteLength(body),
              }).map(([name, value]) => `${name}: ${value}`);
              socket.end(
                `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${lines.join("\r\n")}\r\n\r\n${body}`,
              );
            },
          };
          if (
            !authorizeRemoteDashboard(
              request,
              response,
              dashboardAccessCode,
              true,
            )
          )
            return;
        } else return reject();
      } else if (path === "/api/student/socket" && mode !== "dashboard") {
        if (
          request.headers.origin ||
          (mode === "main" && !isLocalDashboardRequest(request)) ||
          (mode === "tunnel" &&
            (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(
              request.socket.remoteAddress ?? "",
            ) ||
              request.headers["x-forwarded-proto"] !== "https"))
        )
          return reject();
        student = students.get(request.headers["x-lct-seat-id"]);
        token = bearerToken(request);
        if (
          !student ||
          student.clientId !== request.headers["x-lct-client-id"] ||
          request.headers["x-lct-run-id"] !== runId ||
          !validStudentSocket(student, {
            token,
            hostId: request.headers["x-lct-host-id"],
          })
        )
          return reject();
      } else return reject();

      hub.handleUpgrade(request, socket, head, (connection) => {
        connection.alive = true;
        connection.on("pong", () => {
          connection.alive = true;
        });
        connection.on("error", () => connection.terminate());
        let inFlight = 0;
        connection.on("message", async (bytes, binary) => {
          if (binary || inFlight >= 8) return connection.close(1008);
          let message;
          try {
            message = JSON.parse(bytes.toString());
          } catch {
            return connection.close(1008);
          }
          if (
            message?.event !== "rpc" ||
            typeof message.requestId !== "string" ||
            message.requestId.length > 80
          )
            return connection.close(1008);
          if (
            student &&
            !validStudentSocket(student, {
              token,
              hostId: request.headers["x-lct-host-id"],
            })
          )
            return connection.close(1008);
          inFlight++;
          try {
            const result = await dispatchRealtimeAction(
              routeAction,
              request,
              mode,
              student ? "student" : "dashboard",
              message,
            );
            send(connection, {
              event: "rpc:result",
              requestId: message.requestId,
              ...result,
            });
          } catch {
            send(connection, {
              event: "rpc:result",
              requestId: message.requestId,
              status: 500,
              data: { error: "Realtime action failed" },
            });
          } finally {
            inFlight--;
          }
        });
        if (student) {
          studentSockets.get(student)?.connection.terminate();
          studentSockets.set(student, {
            connection,
            token,
            hostId: request.headers["x-lct-host-id"],
          });
          connection.on("close", () => {
            if (studentSockets.get(student)?.connection === connection)
              studentSockets.delete(student);
          });
          // 구버전 확장도 wake를 처리하며, 신버전만 완화된 주기를 사용한다.
          send(connection, { event: "wake", adaptiveHeartbeat, rpc: true });
        } else {
          connection.studentDelta =
            new URL(request.url, "http://localhost").searchParams.get(
              "studentDelta",
            ) === "1";
          dashboards.add(connection);
          connection.on("close", () => dashboards.delete(connection));
          for (const event of transport.poll(null, null).events)
            send(connection, event);
          send(connection, { event: "realtime:ready", rpc: true });
        }
      });
    });
  }

  function closeStudent(student) {
    const entry = studentSockets.get(student);
    if (!entry) return;
    studentSockets.delete(student);
    entry.connection.terminate();
  }

  function wake(student) {
    const entry = studentSockets.get(student);
    if (!entry) return;
    if (!validStudentSocket(student, entry)) return closeStudent(student);
    send(entry.connection, { event: "wake" });
  }

  const timer = setInterval(() => {
    for (const [student, entry] of studentSockets)
      if (!validStudentSocket(student, entry)) closeStudent(student);
    for (const socket of hub?.clients ?? []) {
      if (!socket.alive) {
        socket.terminate();
        continue;
      }
      socket.alive = false;
      if (socket.readyState === 1) socket.ping();
    }
    // 브라우저에서는 프로토콜 ping을 관찰할 수 없으므로 별도 생존 신호를 발행한다.
    for (const socket of dashboards)
      send(socket, { event: "realtime:heartbeat" });
  }, 15000);
  timer.unref();

  return {
    attach,
    wake,
    closeStudent,
    emit(event, payload, legacyPayload) {
      if (!dashboards.size) return;
      const emptyDelta =
        event === "students:delta" &&
        !payload.upsert.length &&
        !payload.remove.length;
      const data = emptyDelta ? null : JSON.stringify({ event, payload });
      let legacyData;
      for (const socket of dashboards) {
        if (event === "students:delta" && !socket.studentDelta) {
          legacyData ??= JSON.stringify({
            event: "students",
            payload: legacyPayload,
          });
          sendSerialized(socket, legacyData);
        } else if (data !== null) sendSerialized(socket, data);
      }
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      for (const socket of hub?.clients ?? []) socket.terminate();
      hub?.close();
    },
  };
}
