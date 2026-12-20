export function createEventStream({
  onlineQuestions,
  activityLogs,
  seatLayout,
  snapshot,
  helpRequests,
  students,
  log,
  onEvent = () => {},
}) {
  const dashboards = new Map();
  const screens = new Map();
  const write = (response, event, payload) => {
    if (response.destroyed || response.writableEnded) return;
    if (response.writableNeedDrain) {
      if (event === "screen:frame") return;
      if (response.writableLength > 4 * 1024 * 1024) {
        response.destroy();
        return;
      }
    }
    response.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };
  // 로컬·원격 폴링은 조교별 커서만 사용한다. 느린 조교가 다른 조교의 전송을 막지 않는다.
  let revision = 0;
  let historyBytes = 0;
  const history = [];
  function emit(event, payload, legacyPayload) {
    const data = JSON.stringify({ event, payload });
    const bytes = Buffer.byteLength(data);
    history.push({ revision: ++revision, data, bytes });
    historyBytes += bytes;
    while (history.length > 128 || historyBytes > 4 * 1024 * 1024)
      historyBytes -= history.shift().bytes;
    for (const { response } of dashboards.values())
      write(
        response,
        event === "students:delta" ? "students" : event,
        event === "students:delta" ? legacyPayload : payload,
      );
    onEvent(event, payload, legacyPayload);
  }
  let previousStudents = new Map();
  function emitStudents() {
    // 새 대시보드는 변경된 좌석만 수신하고 구버전은 전체 목록을 유지한다.
    const current = snapshot();
    const nextStudents = new Map(
      current.map((student) => [student.seatId, JSON.stringify(student)]),
    );
    const upsert = current.filter(
      (student) =>
        previousStudents.get(student.seatId) !==
        nextStudents.get(student.seatId),
    );
    const remove = [...previousStudents.keys()].filter(
      (id) => !nextStudents.has(id),
    );
    previousStudents = nextStudents;
    const delta = { upsert, remove };
    if (upsert.length || remove.length) {
      emit("students:delta", delta, current);
    } else {
      // 구형 SSE 및 WebSocket 클라이언트의 전체 목록 계약만 유지한다.
      for (const { response } of dashboards.values())
        write(response, "students", current);
      onEvent("students:delta", delta, current);
    }
  }
  function initialEvents() {
    return [
      { event: "server-run", payload: activityLogs.run },
      { event: "seat-layout", payload: seatLayout.snapshot() },
      { event: "students", payload: snapshot() },
      { event: "help-requests", payload: helpRequests.snapshot() },
      { event: "online-questions", payload: onlineQuestions.snapshot() },
      { event: "activity-logs-changed", payload: {} },
    ];
  }
  function poll(runId, cursor, studentDelta = false) {
    const previous = Number(cursor);
    const reset =
      runId !== activityLogs.run.id ||
      cursor === null ||
      !Number.isSafeInteger(previous) ||
      previous < (history[0]?.revision ?? revision + 1) - 1 ||
      previous > revision;
    const events = reset
      ? initialEvents()
      : history
          .filter((entry) => entry.revision > previous)
          .map((entry) => JSON.parse(entry.data));
    if (
      !reset &&
      !studentDelta &&
      events.some(({ event }) => event === "students:delta")
    ) {
      // 구버전 폴링은 최신 전체 목록 한 번으로 여러 변경을 대체한다.
      const last = events.findLastIndex(
        ({ event }) => event === "students:delta",
      );
      events[last] = { event: "students", payload: snapshot() };
      return {
        runId: activityLogs.run.id,
        cursor: revision,
        reset,
        events: events.filter(({ event }) => event !== "students:delta"),
      };
    }
    return { runId: activityLogs.run.id, cursor: revision, reset, events };
  }
  function open(response, clientId, channel = "combined") {
    const connections = channel === "screen" ? screens : dashboards;
    connections.get(clientId)?.response.end();
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    response.flushHeaders();
    const connection = { response, screenSeat: null, channel };
    connections.set(clientId, connection);
    response.on("close", () => {
      if (connections.get(clientId) === connection)
        connections.delete(clientId);
    });
    response.write("retry: 1500\n\n");
    if (channel === "screen") {
      write(response, "screen:ready", {});
      return;
    }
    for (const { event, payload } of initialEvents())
      write(response, event, payload);
    log("info", "dashboard_connected", { dashboards: dashboards.size });
  }
  function screenFrame(seatId, share) {
    const targets = [
      ...screens.values(),
      ...[...dashboards.values()].filter(
        (connection) => connection.channel === "combined",
      ),
    ].filter(
      (connection) =>
        connection.screenSeat === seatId &&
        !connection.response.writableNeedDrain,
    );
    if (!targets.length) return;
    const payload = { seatId, frame: share?.frame?.toString("base64") ?? null };
    for (const connection of targets)
      write(connection.response, "screen:frame", payload);
  }
  function subscribe(clientId, seatId) {
    const control = dashboards.get(clientId);
    const connection =
      control?.channel === "combined" ? control : screens.get(clientId);
    if (!control || !connection) return false;
    connection.screenSeat = seatId;
    const share = students.get(seatId)?.screenShare;
    if (share?.frame && Date.now() - share.updatedAt <= 15000)
      write(connection.response, "screen:frame", {
        seatId,
        frame: share.frame.toString("base64"),
      });
    return true;
  }
  const keepAlive = setInterval(() => {
    for (const { response } of [...dashboards.values(), ...screens.values()])
      if (!response.writableNeedDrain) response.write(": heartbeat\n\n");
  }, 10000);
  keepAlive.unref();
  return {
    open,
    emit,
    emitStudents,
    poll,
    screenFrame,
    subscribe,
    close() {
      clearInterval(keepAlive);
      for (const connections of [dashboards, screens]) {
        for (const { response } of connections.values()) response.end();
        connections.clear();
      }
    },
  };
}
