import { test } from "node:test";
import assert from "node:assert/strict";
import { getAnalysisPresentation } from "../../src/features/studentWork/utils/analysisPresentation.ts";

const candidate = {
  estimatedCause: "변수가 정의되지 않음",
  reasoning: "NameError",
  solution: "변수 정의",
  additionalData: [],
};

test("verified result displays cause and solution", () => {
  assert.deepEqual(
    getAnalysisPresentation({ ...candidate, validationStatus: "verified" }),
    {
      kind: "estimated",
      cause: candidate.estimatedCause,
      solution: candidate.solution,
    },
  );
});
test("semantic rejection preserves the candidate and displays a warning", () => {
  assert.deepEqual(
    getAnalysisPresentation({
      ...candidate,
      validationStatus: "semantic_rejected",
    }),
    {
      kind: "estimated",
      cause: candidate.estimatedCause,
      solution: candidate.solution,
      warning: "검증 모델이 해당 분석 결과를 승인하지 않았습니다.",
    },
  );
});
test("missing cause displays the requested guidance", () => {
  assert.deepEqual(
    getAnalysisPresentation({ ...candidate, estimatedCause: null }),
    {
      kind: "unavailable",
      message:
        "오류 원인을 찾을 수 없습니다. 수강생의 최근 실습 상황을 확인해 주세요.",
    },
  );
});
test("verification transport failure is distinct from missing cause", () => {
  assert.match(
    getAnalysisPresentation({
      ...candidate,
      estimatedCause: null,
      validationStatus: "verification_failed",
    }).message,
    /검증 모델의 검증을 완료하지 못했습니다/,
  );
});
