import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createActivityLogStore } from "../../src/logging/activityLogs.js";

test("activity history is isolated by lecture and run, with only business events", () => {
  const root = mkdtempSync(join(tmpdir(), "lct-logs-"));
  try {
    const file = join(root, "activity.json");
    const first = createActivityLogStore(file, { lectureId: "lecture-a" });
    const student = { seatId: "seat-1", seatNumber: 1 };
    first.recordConnection(student, "student_connected");
    first.recordConnection(student, "student_disconnected");
    first.recordHelp({}, "requested");
    const question = {
      ...student,
      id: "q1",
      askedAt: new Date().toISOString(),
      text: "Question",
    };
    first.recordQuestion(question);
    first.recordQuestion(question);
    first.recordAnalysis(student, {
      analysisId: "a1",
      analyzedAt: new Date().toISOString(),
      estimatedCause: "Syntax error",
      reasoning: "Evidence",
    });
    const second = createActivityLogStore(file, { lectureId: "lecture-a" });
    const third = createActivityLogStore(file, { lectureId: "lecture-b" });
    const params = new URLSearchParams({
      lectureId: "lecture-a",
      runId: first.run.id,
    });
    assert.equal(third.listRuns().length, 3);
    assert.equal(second.snapshot().length, 0);
    assert.equal(third.query(params).summary.total, 4);
    assert.equal(third.query(params).summary.questions, 1);
    assert.equal(
      [...third.exportJsonlChunks(params)].join(""),
      third.exportJsonl(params),
    );
    assert.throws(() =>
      third.exportJsonlChunks(new URLSearchParams({ type: "invalid" })),
    );
    assert.equal(
      third.exportJsonl(params).trim().split("\n").map(JSON.parse).length,
      4,
    );
    assert.throws(() =>
      third.query(
        new URLSearchParams({ lectureId: "lecture-b", runId: first.run.id }),
      ),
    );
    assert.ok(
      existsSync(
        join(root, "activity", "lecture-a", first.run.id, "activity.jsonl"),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("lecture names are exact folder names and log filters include legacy named runs", () => {
  const root = mkdtempSync(join(tmpdir(), "lct-named-logs-"));
  try {
    const file = join(root, "activity.json");
    const legacyKey = "AI_Agent--oldhash--old-id";
    const legacyRun = join(root, "activity", legacyKey, "legacy-run");
    mkdirSync(legacyRun, { recursive: true });
    writeFileSync(
      join(legacyRun, "session.json"),
      JSON.stringify({
        id: "legacy-run",
        startedAt: "2020-01-01T00:00:00.000Z",
        lectureId: "old-id",
        lectureName: "AI_Agent",
        storageKey: legacyKey,
      }),
    );
    writeFileSync(join(legacyRun, "activity.jsonl"), "");
    const first = createActivityLogStore(file, { lectureName: "AI_Agent" });
    first.recordConnection(
      { seatId: "seat-1", seatNumber: 1 },
      "student_connected",
    );
    const second = createActivityLogStore(file, { lectureName: "AI_Agent" });
    const third = createActivityLogStore(file, { lectureName: "데이터 분석" });
    assert.equal(first.run.lectureName, "AI_Agent");
    assert.equal(first.run.lectureId, "AI_Agent");
    assert.equal(readdirSync(join(root, "activity", "AI_Agent")).length, 2);
    assert.equal(
      third.listRuns().filter((run) => run.lectureName === "AI_Agent").length,
      3,
    );
    const params = new URLSearchParams({
      lectureName: "AI_Agent",
      runId: first.run.id,
    });
    assert.equal(third.query(params).summary.connected, 1);
    assert.equal(third.exportJsonl(params).trim().split("\n").length, 1);
    assert.equal(
      second.query(
        new URLSearchParams({ lectureName: "AI_Agent", runId: "legacy-run" }),
      ).summary.total,
      0,
    );
    assert.throws(() =>
      third.query(
        new URLSearchParams({
          lectureName: "데이터 분석",
          runId: first.run.id,
        }),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cached log filters refresh after new events and separate search conditions", () => {
  const store = createActivityLogStore(null);
  const student = { seatId: "seat-1", seatNumber: 1 };
  const params = new URLSearchParams({ type: "student_connected" });
  assert.equal(store.query(params).summary.total, 0);
  store.recordConnection(student, "student_connected");
  assert.equal(store.query(params).summary.total, 1);
  assert.equal(
    store.query(new URLSearchParams({ type: "student_disconnected" })).summary
      .total,
    0,
  );
  assert.equal(store.query(params).summary.total, 1);
});
