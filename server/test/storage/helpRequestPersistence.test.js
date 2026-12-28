import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createActivityLogStore } from "../../src/logging/activityLogs.js";
import { createHelpRequestStore } from "../../src/repositories/helpRequests.js";

test("help history persists independently without duplicate activity logs", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-help-history-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const activityFile = join(directory, "activity.json");
  const historyFile = join(directory, "history.json");
  const previousLogs = createActivityLogStore(activityFile);
  const previousStore = createHelpRequestStore(historyFile, previousLogs.run);
  const student = {
    seatId: "seat-1",
    seatNumber: 1,
    clientId: "student",
    telemetrySessionId: "session",
  };
  const call = previousStore.create(student);
  previousStore.transition(
    call.id,
    "start",
    {},
    previousLogs.run.id,
    call.revision,
  );
  const currentLogs = createActivityLogStore(activityFile);
  const currentStore = createHelpRequestStore(historyFile, currentLogs.run);
  assert.equal(currentStore.snapshot(previousLogs.run.id).length, 1);
  assert.deepEqual(
    currentLogs.query(new URLSearchParams({ runId: previousLogs.run.id }))
      .items,
    [],
  );
});

test("recover across empty intermediate runs without resurrecting an already restored call", async (t) => {
  const { issueSession } = await import("../../src/services/studentAuth.js");
  const directory = mkdtempSync(join(tmpdir(), "lct-help-recovery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "help.json");
  const scope = { lectureId: "lecture", layoutGeneration: "initial" };
  const makeStore = (id) =>
    createHelpRequestStore(
      file,
      { id, startedAt: new Date().toISOString() },
      scope,
    );
  const student = {
    seatId: "seat-1",
    seatNumber: 1,
    clientId: "student",
    deviceId: "device",
    telemetrySessionId: "session",
  };
  const token = issueSession(student);
  const first = makeStore("first");
  const original = first.create(student);
  makeStore("empty");
  const third = makeStore("third");
  const reconnected = { ...student, telemetrySessionId: "new-session" };
  issueSession(reconnected);
  const restored = third.restore(reconnected, "first", token);
  assert.equal(restored.restoredFromRequestId, original.id);
  assert.equal(third.transition(restored.id, "start").status, 409);
  assert.equal(
    third.transition(restored.id, "start", {}, "third", restored.revision)
      .status,
    200,
  );
  assert.equal(third.transition(restored.id, "complete").status, 409);
  assert.equal(
    third.transition(
      restored.id,
      "complete",
      {},
      "third",
      restored.revision + 1,
    ).status,
    200,
  );
  assert.equal(makeStore("fourth").restore(reconnected, "first", token), null);
});

test("restored help preserves original error references across successive runs", async (t) => {
  const { createTelemetryStore } =
    await import("../../src/repositories/studentTelemetry.js");
  const directory = mkdtempSync(join(tmpdir(), "lct-help-links-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const student = {
    seatId: "seat-1",
    seatNumber: 1,
    telemetrySessionId: "session-1",
    telemetry: { diagnostics: { counts: { errors: 1 } } },
    workSnapshots: [{ id: "error-1", hasError: true }],
  };
  const first = createTelemetryStore(directory, { id: "first" });
  await first.linkHelp(student, "call-1");
  await first.linkHelp(student, "unrelated-call");
  const second = createTelemetryStore(directory, { id: "second" });
  const reconnected = {
    ...student,
    telemetrySessionId: "session-2",
    workSnapshots: [],
  };
  await second.restoreHelpLinks(reconnected, {
    id: "call-2",
    restoredFromRunId: "first",
    restoredFromRequestId: "call-1",
  });
  const third = createTelemetryStore(directory, { id: "third" });
  await third.restoreHelpLinks(
    { ...reconnected, telemetrySessionId: "session-3" },
    {
      id: "call-3",
      restoredFromRunId: "second",
      restoredFromRequestId: "call-2",
    },
  );
  const records = JSON.parse(
    readFileSync(join(directory, "third", "seat-1.json"), "utf8"),
  );
  assert.equal(records.length, 1);
  assert.equal(records[0].helpRequestId, "call-3");
  assert.equal(records[0].snapshotId, "error-1");
  assert.equal(records[0].snapshotRunId, "first");
  assert.equal(records[0].snapshotSessionId, "session-1");
});

test("durable link intent survives failure and restart without duplicate links", async (t) => {
  const { createTelemetryStore } =
    await import("../../src/repositories/studentTelemetry.js");
  const directory = mkdtempSync(join(tmpdir(), "lct-link-retry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const history = join(directory, "help.json");
  const telemetry = join(directory, "telemetry");
  const firstRun = { id: "first", startedAt: "2026-01-01" };
  const first = createHelpRequestStore(history, firstRun);
  const firstTelemetry = createTelemetryStore(telemetry, firstRun);
  const student = {
    seatId: "seat-1",
    seatNumber: 1,
    clientId: "student",
    telemetrySessionId: "session",
    telemetry: { diagnostics: { counts: { errors: 1 } } },
    workSnapshots: [{ id: "error-1", hasError: true }],
  };
  const call = first.create(student);

  await first.flushLinks(async (runId, request) => {
    await firstTelemetry.writePendingHelpLink(runId, request);
    throw new Error("simulated interruption");
  });
  const secondRun = { id: "second", startedAt: "2026-01-02" };
  const second = createHelpRequestStore(history, secondRun);
  const secondTelemetry = createTelemetryStore(telemetry, secondRun);
  const restored = second.create(
    { ...student, telemetrySessionId: "new-session" },
    { ...call, runId: "first" },
  );
  await second.flushLinks(secondTelemetry.writePendingHelpLink, (error) =>
    assert.fail(error.message),
  );
  const originalRecords = JSON.parse(
    readFileSync(join(telemetry, "first", "seat-1.json"), "utf8"),
  );
  const restoredRecords = JSON.parse(
    readFileSync(join(telemetry, "second", "seat-1.json"), "utf8"),
  );
  assert.equal(originalRecords.length, 1);
  assert.equal(restoredRecords[0].helpRequestId, restored.id);
  assert.equal(restoredRecords[0].snapshotRunId, "first");
  assert.equal(restoredRecords[0].snapshotId, "error-1");
});

test("failed link does not block unrelated calls or prematurely acknowledge restored links", async (t) => {
  let currentTime = Date.now();
  t.mock.method(Date, "now", () => currentTime);
  const directory = mkdtempSync(join(tmpdir(), "lct-link-isolation-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const history = join(directory, "help.json");
  const student = {
    seatId: "seat-1",
    seatNumber: 1,
    clientId: "student",
    telemetrySessionId: "session",
    telemetry: { diagnostics: { counts: { errors: 1 } } },
    workSnapshots: [{ id: "error-1", hasError: true }],
  };
  const first = createHelpRequestStore(history, {
    id: "first",
    startedAt: "2026-01-01",
  });
  const original = first.create(student);
  const second = createHelpRequestStore(history, {
    id: "second",
    startedAt: "2026-01-02",
  });
  const restored = second.create(student, { ...original, runId: "first" });
  const unrelated = second.create({
    ...student,
    seatId: "seat-2",
    clientId: "other",
  });
  const attempted = [];
  await second.flushLinks(async (_, request) => {
    attempted.push(request.id);
    if (request.id === original.id) throw new Error("temporary failure");
  });
  assert.deepEqual(attempted, [original.id, unrelated.id]);
  attempted.length = 0;
  // 백오프 기간에는 실패한 연결을 재시도하지 않고 복원된 연결도 보류한다.
  await second.flushLinks(async (_, request) => {
    attempted.push(request.id);
  });
  assert.deepEqual(attempted, []);
  currentTime += 1_000;
  await second.flushLinks(async (_, request) => {
    attempted.push(request.id);
  });
  assert.deepEqual(attempted, [original.id, restored.id]);
  attempted.length = 0;
  await second.flushLinks(async (_, request) => {
    attempted.push(request.id);
  });
  assert.deepEqual(attempted, []);
});

test("capture labels remain independent of support completion", () => {
  const run = { id: "run" };
  const store = createHelpRequestStore(null, run);
  const student = {
    seatId: "seat-1",
    clientId: "student",
    telemetrySessionId: "session",
  };
  const call = store.create(student, null, 1, null, true);
  // 라벨은 호출 상태와 별도의 revision을 사용한다.
  const label = store.transition(
    call.id,
    "label",
    { errorType: "TypeError", captureNote: "비고" },
    run.id,
    0,
  );
  assert.equal(label.status, 200);
  assert.equal(label.request.labelRevision, 1);
  assert.equal(label.request.revision, call.revision);
  const started = store.transition(
    call.id,
    "start",
    {},
    run.id,
    call.revision,
    () => true,
  );
  const completed = store.transition(
    call.id,
    "complete",
    {},
    run.id,
    started.request.revision,
  );
  assert.equal(completed.request.errorType, "TypeError");
  assert.equal(completed.request.captureNote, "비고");
  const edited = store.transition(
    call.id,
    "label",
    { errorType: "", captureNote: "수정" },
    run.id,
    completed.request.labelRevision,
  );
  assert.equal(edited.status, 200);
  assert.equal(edited.request.status, "completed");
  assert.equal(edited.request.revision, completed.request.revision);
  assert.equal(edited.request.labelRevision, 2);
});
