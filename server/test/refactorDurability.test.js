import { test } from "node:test";
import assert from "node:assert/strict";
<<<<<<< HEAD
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  readJsonRecords,
  appendJsonRecord,
} from "../src/logging/jsonJournal.js";
=======
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { readJsonRecords, appendJsonRecord } from "../src/logging/jsonJournal.js";
>>>>>>> 279184e (fix: AI 오류 원인 분석 영역 중복 생성 문제 해결)
import { createActivityLogStore } from "../src/logging/activityLogs.js";
import { createHelpRequestStore } from "../src/repositories/helpRequests.js";

test("interrupted JSONL tail is preserved separately before append", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-tail-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "records.jsonl");
  writeFileSync(file, '{"id":1}\n{"id":');
  assert.deepEqual(readJsonRecords(file), [{ id: 1 }]);
  appendJsonRecord(file, { id: 2 });
  assert.deepEqual(readJsonRecords(file), [{ id: 1 }, { id: 2 }]);
  const preserved = readdirSync(root).find((name) => name.endsWith(".corrupt"));
  assert.equal(readFileSync(join(root, preserved), "utf8"), '{"id":');
  writeFileSync(file, '{"id":1}');
  appendJsonRecord(file, { id: 2 });
  assert.deepEqual(readJsonRecords(file), [{ id: 1 }, { id: 2 }]);
  writeFileSync(file, 'bad\n{"id":2}\n');
  assert.throws(() => readJsonRecords(file), SyntaxError);
});

test("durable activity intent survives a journal write failure and restart", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-activity-retry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "activity.json");
  const first = createActivityLogStore(file, { lectureId: "lecture" });
  const journal = join(first.runDirectory, "activity.jsonl");
  renameSync(journal, journal + ".backup");
  mkdirSync(journal);
<<<<<<< HEAD
  first.recordConnection(
    { seatId: "seat-1", seatNumber: 1 },
    "student_connected",
  );
  assert.equal(
    readdirSync(join(first.runDirectory, "activity-pending")).length,
    1,
  );
  rmSync(journal, { recursive: true });
  renameSync(journal + ".backup", journal);
  const second = createActivityLogStore(file, { lectureId: "lecture" });
  assert.equal(
    second.query(new URLSearchParams({ runId: first.run.id })).summary
      .connected,
    1,
  );
  assert.equal(
    readdirSync(join(first.runDirectory, "activity-pending")).length,
    0,
  );
=======
  first.recordConnection({ seatId: "seat-1", seatNumber: 1 }, "student_connected");
  assert.equal(readdirSync(join(first.runDirectory, "activity-pending")).length, 1);
  rmSync(journal, { recursive: true });
  renameSync(journal + ".backup", journal);
  const second = createActivityLogStore(file, { lectureId: "lecture" });
  assert.equal(second.query(new URLSearchParams({ runId: first.run.id })).summary.connected, 1);
  assert.equal(readdirSync(join(first.runDirectory, "activity-pending")).length, 0);
>>>>>>> 279184e (fix: AI 오류 원인 분석 영역 중복 생성 문제 해결)
});

test("delayed help snapshot belongs to original completed request, not a newer call", () => {
  const run = { id: "current" };
  const store = createHelpRequestStore(null, run);
<<<<<<< HEAD
  const student = {
    seatId: "seat-1",
    seatNumber: 1,
    clientId: randomUUID(),
    telemetrySessionId: randomUUID(),
  };
=======
  const student = { seatId: "seat-1", seatNumber: 1, clientId: randomUUID(), telemetrySessionId: randomUUID() };
>>>>>>> 279184e (fix: AI 오류 원인 분석 영역 중복 생성 문제 해결)
  const originalSnapshotId = randomUUID();
  const first = store.create(student, null, 1, originalSnapshotId);
  store.transition(first.id, "start", {}, run.id, first.revision);
  store.transition(first.id, "complete", {}, run.id, first.revision + 1);
  const second = store.create(student, null, 1, randomUUID());
  assert.notEqual(first.id, second.id);
<<<<<<< HEAD
  assert.equal(
    store.requestForSnapshot(student, {
      id: originalSnapshotId,
      trigger: "help_requested",
    }).id,
    first.id,
  );
  assert.equal(
    store.requestForSnapshot(student, {
      id: randomUUID(),
      trigger: "help_requested",
    }),
    null,
  );
});

test("capture link waits for persisted body and recovers arrival-before-request ordering", async (t) => {
  const { createTelemetryStore } =
    await import("../src/repositories/studentTelemetry.js");
=======
  assert.equal(store.requestForSnapshot(student, { id: originalSnapshotId, trigger: "help_requested" }).id, first.id);
  assert.equal(store.requestForSnapshot(student, { id: randomUUID(), trigger: "help_requested" }), null);
});

test("capture link waits for persisted body and recovers arrival-before-request ordering", async (t) => {
  const { createTelemetryStore } = await import("../src/repositories/studentTelemetry.js");
>>>>>>> 279184e (fix: AI 오류 원인 분석 영역 중복 생성 문제 해결)
  const root = mkdtempSync(join(tmpdir(), "lct-capture-link-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = { id: "current", startedAt: new Date().toISOString() };
  const telemetry = createTelemetryStore(join(root, "telemetry"), run);
  const store = createHelpRequestStore(join(root, "help.json"), run);
<<<<<<< HEAD
  const student = {
    seatId: "seat-1",
    seatNumber: 1,
    clientId: randomUUID(),
    telemetrySessionId: randomUUID(),
  };
  const snapshot = {
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    trigger: "help_requested",
    hasError: false,
  };
  const request = store.create(student, null, 1, snapshot.id);
  await store.flushLinks(telemetry.writePendingHelpLink, (error) =>
    assert.fail(error.message),
  );
  // 본문이 늦게 도착해도 원래 호출의 연결 의도를 잃지 않는다.
  await telemetry.recordWork(student, snapshot, null);
  await store.flushLinks(telemetry.writePendingHelpLink, (error) =>
    assert.fail(error.message),
  );
  const journal = readJsonRecords(
    join(root, "telemetry", run.id, "seat-1.json"),
  );
=======
  const student = { seatId: "seat-1", seatNumber: 1, clientId: randomUUID(), telemetrySessionId: randomUUID() };
  const snapshot = { id: randomUUID(), capturedAt: new Date().toISOString(), trigger: "help_requested", hasError: false };
  const request = store.create(student, null, 1, snapshot.id);
  await store.flushLinks(telemetry.writePendingHelpLink, (error) => assert.fail(error.message));
  // 본문이 늦게 도착해도 원래 호출의 연결 의도를 잃지 않는다.
  await telemetry.recordWork(student, snapshot, null);
  await store.flushLinks(telemetry.writePendingHelpLink, (error) => assert.fail(error.message));
  const journal = readJsonRecords(join(root, "telemetry", run.id, "seat-1.json"));
>>>>>>> 279184e (fix: AI 오류 원인 분석 영역 중복 생성 문제 해결)
  assert.equal(journal.length, 2);
  assert.equal(journal[1].helpRequestId, request.id);
  assert.equal(journal[1].snapshotId, snapshot.id);
});
