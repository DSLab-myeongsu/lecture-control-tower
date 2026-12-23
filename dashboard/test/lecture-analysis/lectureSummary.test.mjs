import test from "node:test";
import assert from "node:assert/strict";
import { summarizeLecture } from "../../src/features/lectureAnalysis/lectureSummary.ts";

test("empty run has no wait-time or recurring topics", () => {
  const summary = summarizeLecture([], []);
  assert.deepEqual(summary.summary, [
    ["지원 완료", "0 / 0건"],
    ["평균 대기 시간", "—"],
    ["실습 질문", "0건"],
    ["교수님 질문", "0건"],
  ]);
  assert.deepEqual(summary.frequent, []);
  assert.deepEqual(summary.pending, []);
});

test("summary excludes cancelled calls, counts only started calls for wait time, and deduplicates words per question", () => {
  const requestedAt = "2026-01-01T00:00:00Z";
  const summary = summarizeLecture(
    [
      { kind: "professor", text: "Python Python 어떻게", answeredAt: null },
      { kind: "question", text: "python 어떻게", answeredAt: requestedAt },
      { kind: "question", text: "Java Java", answeredAt: null },
    ],
    [
      {
        status: "completed",
        requestedAt,
        startedAt: "2026-01-01T00:01:20Z",
        errorRelated: true,
      },
      { status: "pending", requestedAt, startedAt: null },
      { status: "cancelled", requestedAt, startedAt: "2026-01-01T00:10:00Z" },
      { status: "in_progress", requestedAt, startedAt: "2025-12-31T23:59:59Z" },
    ],
  );
  assert.deepEqual(summary.summary, [
    ["지원 완료", "1 / 3건"],
    ["평균 대기 시간", "0분 40초"],
    ["실습 질문", "2건"],
    ["교수님 질문", "1건"],
  ]);
  assert.equal(summary.errorRelatedCount, 1);
  assert.equal(summary.startedCount, 2);
  assert.deepEqual(summary.frequent, [["python", 2]]);
  assert.deepEqual(summary.pending, [
    "교수님 · Python Python 어떻게",
    "실습 · Java Java",
  ]);
});
