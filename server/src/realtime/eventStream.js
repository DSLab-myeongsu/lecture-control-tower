export function createEventStream({
  onlineQuestions,
  activityLogs,
  seatLayout,
  snapshot,
  helpRequests,
  onEvent = () => {},
  hasLegacyListeners = () => true,
  beforeSnapshot = () => {},
}) {
  // WebSocket 변경 알림을 위한 제한된 HTTP 복구 커서.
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
    onEvent(event, payload, legacyPayload, data);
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
    } else if (hasLegacyListeners()) {
      // 변경이 없어도 구버전 전체 스냅샷 소켓에는 상태를 전달하되 현대 커서는 증가시키지 않는다.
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
      { event: "question-tags", payload: onlineQuestions.tags() },
      { event: "activity-logs-changed", payload: {} },
    ];
  }
  function snapshotSince(runId, cursor, studentDelta = false) {
    beforeSnapshot();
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
      // 전체 좌석 목록을 사용하는 클라이언트는 최신 전체 목록 한 번으로 여러 변경을 대체한다.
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
  function screenFrame(seatId) {
    onEvent("screen:frame-available", { seatId });
  }
  return {
    emit,
    emitStudents,
    snapshotSince,
    screenFrame,
    close() {},
  };
}
