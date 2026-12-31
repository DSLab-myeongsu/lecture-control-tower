import { journalRunRoot } from "../../src/storage/runPaths.js";
import { test } from "node:test";
import assert from "node:assert/strict";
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
  appendJsonRecordAsync,
  closeJournalWorkers,
} from "../../src/logging/jsonJournal.js";
import { createActivityLogStore } from "../../src/logging/activityLogs.js";
import { createHelpRequestStore } from "../../src/repositories/helpRequests.js";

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
});

test("delayed help snapshot belongs to original completed request, not a newer call", () => {
  const run = { id: "current" };
  const store = createHelpRequestStore(null, run);
  const student = {
    seatId: "seat-1",
    seatNumber: 1,
    clientId: randomUUID(),
    telemetrySessionId: randomUUID(),
  };
  const originalSnapshotId = randomUUID();
  const first = store.create(student, null, 1, originalSnapshotId);
  store.transition(first.id, "start", {}, run.id, first.revision);
  store.transition(first.id, "complete", {}, run.id, first.revision + 1);
  const second = store.create(student, null, 1, randomUUID());
  assert.notEqual(first.id, second.id);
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
    await import("../../src/repositories/studentTelemetry.js");
  const root = mkdtempSync(join(tmpdir(), "lct-capture-link-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = { id: "current", startedAt: new Date().toISOString() };
  const telemetry = createTelemetryStore(join(root, "telemetry"), run);
  const store = createHelpRequestStore(join(root, "help.json"), run);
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
  assert.equal(journal.length, 2);
  assert.equal(journal[1].helpRequestId, request.id);
  assert.equal(journal[1].snapshotId, snapshot.id);
});

test("appendJsonRecord repairs externally corrupted tail even after a prior append in the same process", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-journal-corrupt-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const filePath = join(root, "events.jsonl");
  appendJsonRecord(filePath, { seq: 1 });
  // 외부 프로세스 또는 비정상 종료로 마지막 줄이 손상된 상황 시뮬레이션
  writeFileSync(filePath, '{"seq":1}\n{"seq":2,"broken":', "utf8");
  appendJsonRecord(filePath, { seq: 3 });
  assert.deepEqual(readJsonRecords(filePath), [{ seq: 1 }, { seq: 3 }]);
});

test("journalRunRoot rejects non-string paths to prevent [object Object]-runs directories", () => {
  assert.throws(() => journalRunRoot({}), TypeError);
  assert.equal(journalRunRoot("/tmp/activity.jsonl"), "/tmp/activity");
  assert.equal(journalRunRoot("/tmp/activity"), "/tmp/activity-runs");
  assert.equal(journalRunRoot(null), null);
});

test("appendJsonRecord recreates parent directory when removed externally while cached", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-journal-enoent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const nestedDir = join(root, "nested");
  const filePath = join(nestedDir, "events.jsonl");
  appendJsonRecord(filePath, { seq: 1 });
  rmSync(nestedDir, { recursive: true, force: true });
  appendJsonRecord(filePath, { seq: 2 });
  assert.deepEqual(readJsonRecords(filePath), [{ seq: 2 }]);
});

test("appendJsonRecordAsync refreshes deduplication index after external appends across workers", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-journal-worker-dedup-"));
  t.after(() => {
    closeJournalWorkers();
    rmSync(root, { recursive: true, force: true });
  });
  const filePath = join(root, "seat-1.jsonl");
  const firstLink = {
    type: "help_link",
    helpRequestId: "req-1",
    snapshotId: "snap-1",
    runId: "run-1",
  };
  const secondLink = {
    type: "help_link",
    helpRequestId: "req-2",
    snapshotId: "snap-2",
    runId: "run-1",
  };

  // 첫 기록으로 워커 인덱스를 워밍업한 뒤, 다른 워커/외부 경로가 두 번째 링크를 기록한 상황을 재현한다.
  await appendJsonRecordAsync(filePath, firstLink);
  appendJsonRecord(filePath, secondLink);

  // 동일 링크 재전송 시 워커가 파일 크기/시각 변경을 감지해 중복 기록하지 않아야 한다.
  await appendJsonRecordAsync(filePath, secondLink);
  const records = readJsonRecords(filePath);
  assert.equal(records.length, 2);
  assert.deepEqual(
    records.map((item) => item.helpRequestId),
    ["req-1", "req-2"],
  );
});
