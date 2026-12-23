import { test } from "node:test";
import assert from "node:assert/strict";
import { getAnalysisPresentation } from "../../src/features/studentWork/utils/analysisPresentation.ts";

test("estimated result exposes only cause and reasoning", () => {
  assert.deepEqual(
    getAnalysisPresentation({
      estimatedCause: "변수가 정의되지 않음",
      reasoning: "NameError 발생",
      additionalData: ["표시하지 않을 데이터"],
      evidence: [{ quote: "NameError" }],
      cumulativeEstimatedInputTokens: 100,
      validationStatus: "verified",
    }),
    {
      kind: "estimated",
      cause: "변수가 정의되지 않음",
      reasoning: "NameError 발생",
    },
  );
});

test("unavailable result exposes required data instead of reasoning", () => {
  const presentation = getAnalysisPresentation({
    estimatedCause: null,
    reasoning: "표시하지 않을 근거",
    additionalData: ["오류 메시지", "관련 소스 코드", "오류 메시지", " "],
  });
  assert.equal(presentation.kind, "unavailable");
  assert.equal(presentation.cause, "원인 추정 불가");
  assert.deepEqual(presentation.additionalData, [
    "오류 메시지",
    "관련 소스 코드",
  ]);
  assert.equal("reasoning" in presentation, false);
});

test("verification failure without data requests does not invent them", () => {
  const presentation = getAnalysisPresentation({
    estimatedCause: null,
    reasoning: "검증 실패",
    additionalData: [],
    validationStatus: "verification_failed",
  });
  assert.equal(presentation.cause, "원인 추정 불가");
  assert.deepEqual(presentation.additionalData, []);
  assert.match(presentation.emptyMessage, /다시 분석/);
});

test("empty cause is handled as unavailable", () => {
  const presentation = getAnalysisPresentation({
    estimatedCause: " ",
    reasoning: "근거",
    additionalData: [],
  });
  assert.equal(presentation.kind, "unavailable");
  assert.match(presentation.emptyMessage, /제시되지 않았습니다/);
});
