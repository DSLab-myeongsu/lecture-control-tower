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
    assert.throws(() =>
      third.exportJsonlChunks(new URLSearchParams({ type: "invalid" })),
    );
    assert.equal(
      [...third.exportJsonlChunks(params)]
        .join("")
        .trim()
        .split("\n")
        .map(JSON.parse).length,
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
    assert.equal(
      [...third.exportJsonlChunks(params)].join("").trim().split("\n").length,
      1,
    );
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

test("help capture, question attachment, analysis fields, and help completion overwrite work cleanly", () => {
  const root = mkdtempSync(join(tmpdir(), "lct-logs-overwrite-"));
  try {
    const file = join(root, "activity.json");
    const store = createActivityLogStore(file, { lectureName: "AI_Agent" });
    const student = { seatId: "seat-3", seatNumber: 3 };
    const now = new Date().toISOString();

    // 질문 첨부 이미지 메타데이터
    store.recordQuestion({
      id: "q-img",
      seatId: "seat-3",
      seatNumber: 3,
      askedAt: now,
      text: "이 오류가 왜 나나요?",
      attached: true,
    });

    // 조교 호출 캡처
    store.recordHelpCapture({
      id: "h-1",
      seatId: "seat-3",
      seatNumber: 3,
      requestedAt: now,
      attached: true,
    });
    // 첨부 없는 호출 캡처는 기록되지 않음
    store.recordHelpCapture({
      id: "h-no-img",
      seatId: "seat-3",
      seatNumber: 3,
      requestedAt: now,
      attached: false,
    });

    // 오류 분석 결과 (오류 유형, 추정 오류 원인, 해결 방법)
    store.recordAnalysis(student, {
      analysisId: "a-1",
      analyzedAt: now,
      errorType: "SyntaxError",
      estimatedCause: "닫는 괄호가 누락되었습니다.",
      solution: "함수 호출 끝에 )를 추가하세요.",
    });

    // 지원 완료 기록 생성
    store.recordHelpCompleted({
      id: "h-1",
      seatId: "seat-3",
      seatNumber: 3,
      status: "completed",
      completedAt: now,
      recordUpdatedAt: now,
      errorRelated: true,
      reason: "초기 사유",
      notes: "초기 메모",
    });

    // 지원 완료 기록 수정 -> 새 로그를 추가하지 않고 기존 기록을 덮어씀
    const updatedAt = new Date(Date.now() + 5000).toISOString();
    store.recordHelpCompleted({
      id: "h-1",
      seatId: "seat-3",
      seatNumber: 3,
      status: "completed",
      completedAt: now,
      recordUpdatedAt: updatedAt,
      errorRelated: false,
      reason: "수정된 사유",
      notes: "수정된 메모",
    });

    const params = new URLSearchParams({
      lectureName: "AI_Agent",
      runId: store.run.id,
    });
    const result = store.query(params);
    assert.equal(result.summary.total, 4);
    assert.equal(result.summary.questions, 1);
    assert.equal(result.summary.helpCaptures, 1);
    assert.equal(result.summary.analysis, 1);
    assert.equal(result.summary.helpCompleted, 1);

    const questionLog = result.items.find((l) => l.type === "student_question");
    assert.equal(questionLog.attached, true);
    assert.equal(questionLog.attachmentId, "q-img");

    const captureLog = result.items.find((l) => l.type === "help_capture");
    assert.equal(captureLog.attachmentId, "h-1");

    const analysisLog = result.items.find((l) => l.type === "error_analysis");
    assert.ok(analysisLog.detail.includes("오류 유형: SyntaxError"));
    assert.ok(
      analysisLog.detail.includes(
        "추정 오류 원인: 닫는 괄호가 누락되었습니다.",
      ),
    );
    assert.ok(
      analysisLog.detail.includes("해결 방법: 함수 호출 끝에 )를 추가하세요."),
    );

    const completedLog = result.items.find((l) => l.type === "help_completed");
    assert.equal(completedLog.supportRecord.errorRelated, false);
    assert.equal(completedLog.supportRecord.reason, "수정된 사유");
    assert.equal(completedLog.supportRecord.notes, "수정된 메모");
    assert.equal(completedLog.supportRecord.recordUpdatedAt, updatedAt);

    // JSONL 내보내기에도 중복 없이 1건만 존재해야 함
    const exported = [...store.exportJsonlChunks(params)]
      .join("")
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(exported.length, 4);
    assert.equal(
      exported.filter((l) => l.id === "help_completed:h-1").length,
      1,
    );
    // 재시작 후 디스크에서 다시 읽어도 중복 없이 덮어써진 상태여야 함
    const restarted = createActivityLogStore(file, { lectureName: "AI_Agent" });
    const reloaded = restarted.query(params);
    assert.equal(reloaded.summary.total, 4);
    assert.equal(reloaded.summary.helpCompleted, 1);
    const reloadedCompleted = reloaded.items.find(
      (l) => l.type === "help_completed",
    );
    assert.equal(reloadedCompleted.supportRecord.reason, "수정된 사유");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("help capture label saves label metadata and overwrites cleanly on edit", () => {
  const root = mkdtempSync(join(tmpdir(), "lct-logs-label-"));
  try {
    const file = join(root, "activity.json");
    const store = createActivityLogStore(file, { lectureName: "AI_Agent" });
    const labeledAt = "2026-12-24T07:00:00.000Z";
    const labelUpdatedAt = "2026-12-24T07:05:00.000Z";

    store.recordHelpCapture(
      {
        id: "h-label-1",
        seatId: "seat-5",
        seatNumber: 5,
        requestedAt: "2026-12-24T06:55:00.000Z",
        labeledAt,
        labelUpdatedAt: labeledAt,
        attached: true,
        errorType: "NameError",
        captureNote: "초기 라벨 비고",
      },
      { attachmentPath: "attachments/help/h-label-1.jpg" },
    );

    store.recordHelpCapture(
      {
        id: "h-label-1",
        seatId: "seat-5",
        seatNumber: 5,
        requestedAt: "2026-12-24T06:55:00.000Z",
        labeledAt,
        labelUpdatedAt,
        attached: true,
        errorType: "TypeError",
        captureNote: "수정된 라벨 비고",
      },
      { attachmentPath: "attachments/help/h-label-1.jpg" },
    );

    const params = new URLSearchParams({
      lectureName: "AI_Agent",
      runId: store.run.id,
      type: "help_capture",
    });
    const result = store.query(params);
    assert.equal(result.summary.total, 1);
    assert.equal(result.summary.helpCaptures, 1);
    const entry = result.items[0];
    assert.equal(entry.attached, true);
    assert.equal(entry.attachmentId, "h-label-1");
    assert.equal(entry.attachmentPath, "attachments/help/h-label-1.jpg");
    assert.equal(entry.occurredAt, labelUpdatedAt);
    assert.deepEqual(entry.captureLabel, {
      errorType: "TypeError",
      captureNote: "수정된 라벨 비고",
      labeledAt,
      labelUpdatedAt,
    });
    assert.ok(entry.detail.includes("오류 유형: TypeError"));
    assert.ok(entry.detail.includes("비고: 수정된 라벨 비고"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("survey roster preserves the last full seat layout for each run", (context) => {
  const root = mkdtempSync(join(tmpdir(), "lct-survey-roster-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "activity.json");
  const first = createActivityLogStore(file);
  first.saveSurveySeatLayout({
    seatPositions: [{ id: "seat-1", seatNumber: 1 }],
  });
  first.recordConnection(
    { seatId: "seat-1", seatNumber: 1 },
    "student_connected",
  );
  first.saveSurveySeatLayout({
    seatPositions: [
      { id: "seat-1", seatNumber: 1 },
      { id: "online-1", seatNumber: 1 },
      { id: "seat-2", seatNumber: 2 },
    ],
  });
  const olderUnified = createActivityLogStore(file);
  writeFileSync(
    join(olderUnified.runDirectory, "seat-layout.json"),
    JSON.stringify({
      seatPositions: [{ id: "seat-5", seatNumber: 1 }],
    }),
  );
  const missingLayout = createActivityLogStore(file);
  const current = createActivityLogStore(file);
  const runs = current.listRuns();
  assert.deepEqual(current.surveySeatRoster(first.run.id, runs), [
    { seatId: "seat-1", seatNumber: 1 },
    { seatId: "online-1", seatNumber: 1 },
    { seatId: "seat-2", seatNumber: 2 },
  ]);
  assert.deepEqual(current.surveySeatRoster(olderUnified.run.id, runs), [
    { seatId: "seat-5", seatNumber: 1 },
  ]);
  assert.equal(current.surveySeatRoster(missingLayout.run.id, runs), null);
  assert.equal(current.surveySeatRoster("legacy", runs), null);
});
