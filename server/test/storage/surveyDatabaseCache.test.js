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
