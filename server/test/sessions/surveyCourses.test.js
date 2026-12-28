import test from "node:test";
import assert from "node:assert/strict";
import { resolveSurveyCourse } from "../../src/repositories/surveyCourses.js";

test("lecture names select the matching survey without a separate setting", () => {
  assert.equal(resolveSurveyCourse("AI Agent"), "ai-agents");
  assert.equal(resolveSurveyCourse("AI 에이전트"), "ai-agents");
  assert.equal(resolveSurveyCourse("데이터 인텔리전스"), "data-intelligence");
  assert.equal(resolveSurveyCourse("ChatGPT 활용"), "chatgpt");
  assert.equal(resolveSurveyCourse("데이터 분석"), "data-intelligence");
  assert.equal(resolveSurveyCourse("ChatGPT 활용 마스터"), "chatgpt");
  assert.equal(resolveSurveyCourse("unregistered lecture"), undefined);
});
