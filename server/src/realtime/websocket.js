import { dispatchRealtimeAction, realtimeActions } from "./actionRpc.js";
import { STATUS_CODES } from "node:http";
import { performance } from "node:perf_hooks";
import { WebSocketServer } from "ws";
import { chromeMatches } from "../services/chromeSession.js";
import { bearerToken, validSession } from "../services/studentAuth.js";
import { editorExpired, editorMatches } from "../services/editorSession.js";
import { isLocalDashboardRequest } from "../http/localDashboard.js";
import { connectionMode } from "../http/connectionSecurity.js";
import { authorizeRemoteDashboard } from "../http/remoteDashboard.js";

const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGE_BYTES = MAX_BUFFER_BYTES - 4096;
const MAX_IN_FLIGHT = 8;
const HEARTBEAT_FRAME = JSON.stringify({ event: "realtime:heartbeat" });
export const STUDENT_SHUTDOWN_CODE = 4001;
export const STUDENT_SHUTDOWN_REASON = "SERVER_SHUTDOWN";

export function createRealtimeSockets({
  students,
  revokedClients,
  runId,
  dashboardAccessCode,
  instructorSignals,
  transport,
  routeAction,
  adaptiveHeartbeat = true,
  localOnly = false,
  allowExternalHttp = false,
  onDashboardCountChange = () => {},
  log = () => {},
  withContext = (_clientRequestId, fn) => fn(),
}) {
  const hub = new WebSocketServer({
    noServer: true,
    maxPayload: 3 * 1024 * 1024 + 64 * 1024,
    perMessageDeflate: false,
  });
  const dashboards = new Set();
  const instructors = new Set();
  let lastInstructorSnapshot;
  function emitInstructorSignals(force = false) {
    if (!instructors.size) return;
    const data = JSON.stringify(instructorSignals.snapshot());
    if (!force && data === lastInstructorSnapshot) return;
    lastInstructorSnapshot = data;
    for (const socket of instructors) sendSerialized(socket, data);
  }
  const studentSockets = new Map();
  const companionSockets = new Map();
  const companionsByStudent = new Map();
  let closed = false;

  function setCompanionSocket(identity, entry) {
    const previous = companionSockets.get(identity);
    if (previous) {
      const previousSet = companionsByStudent.get(previous.student);
      previousSet?.delete(identity);
      if (previousSet?.size === 0) companionsByStudent.delete(previous.student);
      previous.connection.terminate();
    }
    companionSockets.set(identity, entry);
    let identities = companionsByStudent.get(entry.student);
    if (!identities) {
      identities = new Set();
      companionsByStudent.set(entry.student, identities);
    }
    identities.add(identity);
  }

  function deleteCompanionSocket(identity, expectedConnection = null) {
    const existing = companionSockets.get(identity);
    if (!existing) return null;
    if (expectedConnection && existing.connection !== expectedConnection)
      return null;
    companionSockets.delete(identity);
    const identities = companionsByStudent.get(existing.student);
    identities?.delete(identity);
    if (identities?.size === 0) companionsByStudent.delete(existing.student);
    return existing;
  }

  function sendSerialized(socket, data) {
    if (socket.readyState !== 1) return;
    // 느린 수신자가 다음 전송까지 포함해 과도한 버퍼를 쌓지 않도록 한다.
    if (socket.bufferedAmount + Buffer.byteLength(data) > MAX_BUFFER_BYTES) {
      log("warn", "realtime_backpressure_disconnect", {
        bufferedAmount: socket.bufferedAmount,
      });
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

  // 큰 상태는 WebSocket 변경 알림과 HTTP 커서 조회로 처리한다.
  function switchToSnapshot(socket) {
    if (socket.snapshotOnly) return;
    if (!socket.snapshotFallback) {
      socket.terminate();
      return;
    }
    socket.snapshotOnly = true;
    log("info", "realtime_snapshot_fallback", { dashboards: dashboards.size });
    send(socket, {
      event: "realtime:snapshot-required",
      rpc: true,
      actions: [...realtimeActions.dashboard],
    });
  }

  function sendDashboardEvent(socket, data) {
    if (socket.snapshotOnly) {
      send(socket, { event: "realtime:invalidate" });
      return;
    }
    if (
      socket.snapshotFallback &&
      Buffer.byteLength(data) > MAX_MESSAGE_BYTES
    ) {
      switchToSnapshot(socket);
      return;
    }
    sendSerialized(socket, data);
  }

  function sendResult(socket, requestId, result) {
    const serialized = JSON.stringify({
      event: "rpc:result",
      requestId,
      ...result,
    });
    // 업무 처리 결과는 기존 요청 ID로 HTTP에서 다시 조회할 수 있다.
    if (Buffer.byteLength(serialized) > MAX_MESSAGE_BYTES) {
      send(socket, {
        event: "rpc:result",
        requestId,
        status: 413,
        data: {
          code: "REALTIME_HTTP_REQUIRED",
          error: "Use HTTP for this response",
        },
      });
      return;
    }
    sendSerialized(socket, serialized);
  }

  function validStudentSocket(student, entry) {
    return (
      students.get(student.seatId) === student &&
      !revokedClients.has(student.clientId) &&
      (entry.companion
        ? chromeMatches(student, entry.token) ||
          ((student.floating || student.chromeOwner) &&
            validSession(student, entry.token))
        : student.floating
          ? !editorExpired(student) &&
            editorMatches(student, entry.token, entry.hostId, { touch: false })
          : validSession(student, entry.token) &&
            (!student.extensionHostId ||
              student.extensionHostId === entry.hostId))
    );
  }

  function attach(listener) {
    if (!listener) return;
    listener.on("upgrade", (request, socket, head) => {
      socket.on("error", () => socket.destroy());
      const reject = () => {
        if (!socket.destroyed && socket.writable) {
          socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        } else {
          socket.destroy();
        }
      };
      const mode = connectionMode(request, allowExternalHttp);
      if (closed || !mode || (localOnly && mode !== "main")) return reject();
      let path;
      try {
        path = new URL(request.url, "http://localhost").pathname;
      } catch {
        socket.destroy();
        return;
      }
      let student, token;
      const companion = path === "/api/student/companion-socket";
      if (path === "/api/instructor/socket") {
        if (
          !["main", "tls", "tunnel"].includes(mode) ||
          !instructorSignals?.authorizeSocket(request)
        )
          return reject();
      } else if (path === "/api/dashboard/socket") {
        if (mode === "main" && !isLocalDashboardRequest(request))
          return reject();
        if (mode !== "main") {
          if (!dashboardAccessCode) return reject();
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
            end(body = "") {
              const payload = body ?? "";
              const lines = Object.entries({
                ...headers,
                Connection: "close",
                "Content-Length": Buffer.byteLength(payload),
              }).flatMap(([name, value]) =>
                Array.isArray(value)
                  ? value.map((item) => `${name}: ${item}`)
                  : [`${name}: ${value}`],
              );
              if (!socket.destroyed && socket.writable) {
                socket.end(
                  `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${lines.join("\r\n")}\r\n\r\n${payload}`,
                );
              } else {
                socket.destroy();
              }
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
        }
      } else if (path === "/api/student/socket" || companion) {
        if (companion && request.headers.origin) {
          if (!/^chrome-extension:\/\/[a-p]{32}$/.test(request.headers.origin))
            return reject();
          // 브라우저 WebSocket은 임의 헤더를 설정할 수 없으므로 자격 증명을 서브프로토콜로 전달한다.
          const [protocol, seat, client, run, secret, ...extra] = (
            request.headers["sec-websocket-protocol"] || ""
          ).split(/,\s*/);
          if (protocol !== "lct-session" || !secret || extra.length)
            return reject();
          Object.assign(request.headers, {
            authorization: "Bearer " + secret,
            "x-lct-seat-id": seat,
            "x-lct-client-id": client,
            "x-lct-run-id": run,
          });
        } else if (request.headers.origin) return reject();
        student = students.get(request.headers["x-lct-seat-id"]);
        token = bearerToken(request);
        if (
          !student ||
          student.clientId !== request.headers["x-lct-client-id"] ||
          request.headers["x-lct-run-id"] !== runId ||
          !validStudentSocket(student, {
            token,
            companion,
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
        if (path === "/api/instructor/socket") {
          // 강사용 소켓은 집계·선택 질문 수신만 허용하며 조교 RPC에 접근하지 않는다.
          instructors.add(connection);
          connection.on("close", () => {
            instructors.delete(connection);
            if (!instructors.size) lastInstructorSnapshot = undefined;
          });
          connection.on("message", () => connection.close(1008));
          send(connection, instructorSignals.snapshot());
          return;
        }
        let inFlight = 0;
        connection.on("message", async (bytes, binary) => {
          if (binary) return connection.close(1008);
          let message;
          try {
            message = JSON.parse(bytes.toString());
          } catch {
            return connection.close(1008);
          }
          if (!student && message?.event === "screen:subscribe") {
            const seatId = message.seatId;
            if (
              seatId !== null &&
              (typeof seatId !== "string" || seatId.length > 128)
            )
              return connection.close(1008);
            connection.screenSeat = seatId;
            return;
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
              companion,
              hostId: request.headers["x-lct-host-id"],
            })
          )
            return connection.close(1008);
          if (inFlight >= MAX_IN_FLIGHT) {
            // 정상 요청의 일시적인 과부하로 전체 연결을 종료하지 않는다.
            log("warn", "realtime_rpc_overloaded", {
              action:
                typeof message.action === "string" ? message.action : "unknown",
            });
            sendResult(connection, message.requestId, {
              status: 429,
              retryAfter: "1",
              data: { error: "Too many concurrent realtime requests" },
            });
            return;
          }
          inFlight++;
          const rpcStartedAt = performance.now();
          try {
            await withContext(message.requestId, async () => {
              const { errorCode, ...result } = await dispatchRealtimeAction(
                routeAction,
                request,
                mode,
                student ? "student" : "dashboard",
                message,
              );
              if (result.status >= 400) {
                log(
                  result.status >= 500 ? "error" : "warn",
                  "realtime_action_failed",
                  {
                    action:
                      typeof message.action === "string"
                        ? message.action
                        : "unknown",
                    statusCode: result.status,
                    code: errorCode ?? result.data?.code ?? undefined,
                    durationMs: Math.round(performance.now() - rpcStartedAt),
                  },
                );
              }
              sendResult(connection, message.requestId, result);
            });
          } catch (error) {
            log("error", "realtime_action_failed", {
              action:
                typeof message.action === "string" ? message.action : "unknown",
              errorType: error?.name ?? "Error",
              code: error?.code ?? "unknown",
            });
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
          connection.isStudent = true;
          const entry = {
            student,
            companion,
            connection,
            token,
            hostId: request.headers["x-lct-host-id"],
          };
          if (companion) {
            setCompanionSocket(token, entry);
            connection.on("close", () => {
              deleteCompanionSocket(token, connection);
            });
          } else {
            studentSockets.get(student)?.connection.terminate();
            studentSockets.set(student, entry);
            connection.on("close", () => {
              if (studentSockets.get(student)?.connection === connection)
                studentSockets.delete(student);
            });
          }
          // 구버전 확장도 wake를 처리하며, 신버전만 완화된 주기를 사용한다.
          send(connection, { event: "wake", adaptiveHeartbeat, rpc: true });
        } else {
          const capabilities = new URL(request.url, "http://localhost")
            .searchParams;
          connection.studentDelta = capabilities.get("studentDelta") === "1";
          connection.snapshotFallback =
            capabilities.get("snapshotFallback") === "1";
          connection.screenSeat = null;
          dashboards.add(connection);
          onDashboardCountChange(dashboards.size);
          log("info", "dashboard_connected", { dashboards: dashboards.size });
          connection.on("close", () => {
            if (dashboards.delete(connection)) {
              onDashboardCountChange(dashboards.size);
              log("info", "dashboard_disconnected", {
                dashboards: dashboards.size,
              });
            }
          });
          const initialEvents = transport
            .snapshotSince(null, null)
            .events.map((event) => JSON.stringify(event));
          const initialBytes = initialEvents.reduce(
            (total, event) => total + Buffer.byteLength(event),
            0,
          );
          if (connection.snapshotFallback && initialBytes > MAX_MESSAGE_BYTES) {
            switchToSnapshot(connection);
          } else {
            for (const event of initialEvents)
              sendDashboardEvent(connection, event);
            send(connection, {
              event: "realtime:ready",
              rpc: true,
              actions: [...realtimeActions.dashboard],
            });
          }
        }
      });
    });
  }

  function closeEditor(student) {
    const entry = studentSockets.get(student);
    studentSockets.delete(student);
    entry?.connection.terminate();
  }

  function closeStudent(student) {
    closeEditor(student);
    const identities = companionsByStudent.get(student);
    if (!identities) return;
    for (const identity of [...identities]) {
      const companion = deleteCompanionSocket(identity);
      companion?.connection.terminate();
    }
  }

  function wake(student) {
    if (!student) return;
    const entry = studentSockets.get(student);
    if (entry) {
      if (!validStudentSocket(student, entry)) closeStudent(student);
      else send(entry.connection, { event: "wake" });
    }
    const identities = companionsByStudent.get(student);
    if (!identities) return;
    for (const identity of [...identities]) {
      const companion = companionSockets.get(identity);
      if (!companion) continue;
      if (!validStudentSocket(student, companion)) {
        deleteCompanionSocket(identity);
        companion.connection.terminate();
        continue;
      }
      send(companion.connection, { event: "wake" });
    }
  }

  function notifySurveyCompleted({ kind, course, submissionId }) {
    if (!submissionId || (kind !== "survey" && kind !== "evaluation")) return;
    for (const [identity, entry] of companionSockets) {
      if (!validStudentSocket(entry.student, entry)) {
        deleteCompanionSocket(identity);
        entry.connection.terminate();
        continue;
      }
      if (entry.student.surveySubmissions?.[kind] === submissionId) {
        send(entry.connection, {
          event: "survey:completed",
          payload: { kind, course, submissionId },
        });
      }
    }
  }

  const timer = setInterval(() => {
    for (const [student, entry] of studentSockets)
      if (!validStudentSocket(student, entry)) closeStudent(student);
    for (const [identity, entry] of companionSockets)
      if (!validStudentSocket(entry.student, entry)) {
        deleteCompanionSocket(identity);
        entry.connection.terminate();
      }
    for (const socket of hub.clients) {
      if (!socket.alive) {
        socket.terminate();
        continue;
      }
      socket.alive = false;
      if (socket.readyState === 1) {
        socket.ping(undefined, undefined, (error) => {
          if (error) socket.terminate();
        });
      }
    }
    // 브라우저에서는 프로토콜 ping을 관찰할 수 없으므로 별도 생존 신호를 발행한다.
    for (const socket of instructors) sendSerialized(socket, HEARTBEAT_FRAME);
    for (const socket of dashboards) sendSerialized(socket, HEARTBEAT_FRAME);
    for (const { connection } of companionSockets.values())
      sendSerialized(connection, HEARTBEAT_FRAME);
  }, 15000);
  timer.unref();

  return {
    attach,
    emitInstructorSignals,
    wake,
    notifySurveyCompleted,
    closeStudent,
    closeEditor,
    hasLegacyDashboards() {
      for (const socket of dashboards) if (!socket.studentDelta) return true;
      return false;
    },
    emit(event, payload, legacyPayload, serializedData) {
      if (!dashboards.size) return;
      const emptyDelta =
        event === "students:delta" &&
        !payload.upsert.length &&
        !payload.remove.length;
      const data = emptyDelta
        ? null
        : (serializedData ?? JSON.stringify({ event, payload }));
      let legacyData;
      for (const socket of dashboards) {
        if (event === "screen:frame-available") {
          if (socket.screenSeat !== payload?.seatId) continue;
          sendSerialized(socket, data);
          continue;
        }
        if (event === "students:delta" && !socket.studentDelta) {
          legacyData ??= JSON.stringify({
            event: "students",
            payload: legacyPayload,
          });
          sendDashboardEvent(socket, legacyData);
        } else if (data !== null) sendDashboardEvent(socket, data);
      }
    },
    close({
      force = false,
      studentCloseCode = STUDENT_SHUTDOWN_CODE,
      studentCloseReason = STUDENT_SHUTDOWN_REASON,
      graceMs = 250,
    } = {}) {
      if (closed) return Promise.resolve();
      closed = true;
      clearInterval(timer);
      onDashboardCountChange(0);
      const pendingSockets = [];
      for (const socket of hub.clients) {
        if (!force && socket.readyState === 1) {
          try {
            if (socket.isStudent) {
              socket.close(studentCloseCode, studentCloseReason);
            } else {
              socket.close(1001, "Server shutting down");
            }
            pendingSockets.push(socket);
          } catch {
            socket.terminate();
          }
        } else {
          socket.terminate();
        }
      }
      hub.close();
      if (!pendingSockets.length) return Promise.resolve();
      return new Promise((resolve) => {
        let remaining = pendingSockets.length;
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(forceTimer);
          resolve();
        };
        const onSocketClose = () => {
          remaining -= 1;
          if (remaining <= 0) finish();
        };
        const forceTimer = setTimeout(() => {
          for (const socket of pendingSockets) {
            if (socket.readyState !== 3) socket.terminate();
          }
          finish();
        }, graceMs);
        forceTimer.unref();
        for (const socket of pendingSockets) {
          if (socket.readyState === 3) {
            onSocketClose();
          } else {
            socket.once("close", onSocketClose);
          }
        }
      });
    },
  };
}
