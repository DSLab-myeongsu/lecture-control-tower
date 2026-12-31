import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleSurvey } from "../../src/survey/app.js";
import { openSurveyStore } from "../../src/survey/database.js";

test("설문 저장소는 내부 쓰기와 외부 프로세스 파일 변경 시 캐시를 정확히 갱신한다", () => {
  const dir = mkdtempSync(join(tmpdir(), "lct-survey-cache-"));
  try {
    const store = openSurveyStore(join(dir, "survey.jsonl"));

    assert.equal(store.evaluationIsOpen("ai-agent"), true);
    assert.equal(store.currentSurveyRound("ai-agent"), 1n);
    assert.equal(
      store.responseRows("responses", { slug: "ai-agent" }, { surveyRound: 1n })
        .length,
      0,
    );

    // 내부 저장 후 즉시 반영
    store.saveSubmission("responses", {
      submissionId: "sub-1",
      courseSlug: "ai-agent",
      submittedAt: "2026-12-27T01:00:00.000Z",
      answers: { q1: "A" },
      surveyRound: 1n,
    });
    assert.equal(store.hasSubmission("responses", "ai-agent", "sub-1"), true);
    assert.equal(
      store.responseRows("responses", { slug: "ai-agent" }, { surveyRound: 1n })
        .length,
      1,
    );

    // 외부 프로세스가 responses.jsonl에 직접 추가한 경우도 크기/mtime 변경으로 즉시 감지
    appendFileSync(
      store.paths.responsesFile,
      JSON.stringify({
        submissionId: "sub-2",
        course: "ai-agent",
        submittedAt: "2026-12-27T01:05:00.000Z",
        surveyRound: "1",
        answers: { q1: "B" },
      }) + "\n",
      "utf8",
    );
    assert.equal(
      store.responseRows("responses", { slug: "ai-agent" }, { surveyRound: 1n })
        .length,
      2,
    );
    assert.deepEqual(store.countsByCourse("responses"), { "ai-agent": 2 });

    // 메타 정보 및 이전 회차 호환성 검증
    store.setEvaluationIntake("ai-agent", false);
    assert.equal(store.evaluationIsOpen("ai-agent"), false);

    // 외부 프로세스가 meta.json을 변경한 경우도 즉시 반영
    writeFileSync(
      store.paths.metaFile,
      JSON.stringify({
        surveyRounds: { "ai-agent": "2" },
        evaluationIntake: { "ai-agent": true },
      }),
      "utf8",
    );
    assert.equal(store.currentSurveyRound("ai-agent"), 2n);
    assert.equal(store.evaluationIsOpen("ai-agent"), true);

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("handleSurvey는 openStore를 통해 전달된 캐시 저장소를 닫지 않고 재사용한다", () => {
  const dir = mkdtempSync(join(tmpdir(), "lct-survey-worker-cache-"));
  const database = join(dir, "survey.jsonl");
  const store = openSurveyStore(database);
  let openCalls = 0;
  try {
    const openStore = () => {
      openCalls++;
      return store;
    };
    const first = handleSurvey({
      database,
      course: "ai-agents",
      prefix: "/surveys/ai-agents",
      path: "/",
      method: "GET",
      body: Buffer.alloc(0),
      headers: {},
      openStore,
    });
    assert.equal(first.status, 200);

    store.saveSubmission("responses", {
      submissionId: "sub-reuse-1",
      courseSlug: "ai-agents",
      submittedAt: "2026-12-27T02:00:00.000Z",
      answers: { q1: "A" },
      surveyRound: 1n,
    });

    const second = handleSurvey({
      database,
      course: null,
      prefix: "/survey-admin",
      path: "/admin/ai-agents",
      method: "GET",
      body: Buffer.alloc(0),
      headers: {},
      openStore,
    });
    assert.equal(second.status, 200);
    assert.equal(openCalls, 2);
    // handleSurvey가 외부 캐시 저장소를 close()하지 않았으므로 캐시가 유지된다.
    assert.equal(
      store.hasSubmission("responses", "ai-agents", "sub-reuse-1"),
      true,
    );
    assert.deepEqual(store.countsByCourse("responses"), { "ai-agents": 1 });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("설문 저장소는 runId별 중복 제출 검사를 증분 캐시와 외부 변경 모두에서 일관되게 유지한다", () => {
  const dir = mkdtempSync(join(tmpdir(), "lct-survey-run-index-"));
  try {
    const store = openSurveyStore(join(dir, "survey.jsonl"));
    // 캐시 워밍
    assert.equal(store.hasSubmission("evaluations", "ai-agent", "eval-1", "run-1"), false);
    store.saveSubmission("evaluations", {
      submissionId: "eval-1",
      courseSlug: "ai-agent",
      submittedAt: "2026-12-27T03:00:00.000Z",
      answers: { q1: "5" },
      run: { id: "run-1", startedAt: "2026-12-27T00:00:00.000Z", lectureName: "AI" },
    });
    assert.equal(store.hasSubmission("evaluations", "ai-agent", "eval-1"), true);
    assert.equal(store.hasSubmission("evaluations", "ai-agent", "eval-1", "run-1"), true);
    assert.equal(store.hasSubmission("evaluations", "ai-agent", "eval-1", "run-2"), false);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("설문 저장소는 다른 워커의 추가 기록을 증분 tail 읽기로 반영하고 파일 축소 시 전체 재읽기로 복구한다", () => {
  const dir = mkdtempSync(join(tmpdir(), "lct-survey-tail-"));
  try {
    const dbPath = join(dir, "survey.jsonl");
    const reader = openSurveyStore(dbPath);
    const writer = openSurveyStore(dbPath);
    const run = {
      id: "run-tail-1",
      startedAt: "2026-12-30T00:00:00.000Z",
      lectureName: "AI",
    };

    writer.saveSubmission("evaluations", {
      submissionId: "eval-tail-1",
      courseSlug: "ai-agent",
      submittedAt: "2026-12-30T01:00:00.000Z",
      answers: { q1: "5" },
      run,
    });
    assert.equal(
      reader.hasSubmission("evaluations", "ai-agent", "eval-tail-1", "run-tail-1"),
      true,
    );

    // 다른 저장소 인스턴스가 추가 기록을 남기면 증분 tail 읽기로 즉시 반영된다.
    writer.saveSubmission("evaluations", {
      submissionId: "eval-tail-2",
      courseSlug: "ai-agent",
      submittedAt: "2026-12-30T01:01:00.000Z",
      answers: { q1: "4" },
      run,
    });
    writer.saveSubmission("evaluations", {
      submissionId: "eval-tail-3",
      courseSlug: "ai-agent",
      submittedAt: "2026-12-30T01:02:00.000Z",
      answers: { q1: "3" },
      run,
    });
    assert.equal(
      reader.hasSubmission("evaluations", "ai-agent", "eval-tail-2", "run-tail-1"),
      true,
    );
    assert.equal(
      reader.hasSubmission("evaluations", "ai-agent", "eval-tail-3", "run-tail-1"),
      true,
    );
    assert.deepEqual(reader.countsByCourse("evaluations"), { "ai-agent": 3 });

    // 외부에서 파일이 축소·교체되면 전체 재읽기로 안전하게 복구한다.
    writeFileSync(
      join(dir, "survey.evaluations.jsonl"),
      JSON.stringify({
        submissionId: "eval-tail-1",
        course: "ai-agent",
        submittedAt: "2026-12-30T01:00:00.000Z",
        answers: { q1: "5" },
        runId: "run-tail-1",
      }) + "\n",
      "utf8",
    );
    assert.equal(
      reader.hasSubmission("evaluations", "ai-agent", "eval-tail-1", "run-tail-1"),
      true,
    );
    assert.equal(
      reader.hasSubmission("evaluations", "ai-agent", "eval-tail-2", "run-tail-1"),
      false,
    );
    assert.deepEqual(reader.countsByCourse("evaluations"), { "ai-agent": 1 });
    reader.close();
    writer.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
