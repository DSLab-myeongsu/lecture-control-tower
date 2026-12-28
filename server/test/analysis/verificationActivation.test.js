import { test } from "node:test";
import assert from "node:assert/strict";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";

const analysisModel = "openai/gpt-6-luna";
const verificationModel = "openai/gpt-5.4";
const snapshot = { id: "test", trigger: "diagnostic_error" };
const candidate = {
  errorType: "reference",
  estimatedCause: "변수 x 미정의",
  solution: "변수 x를 먼저 정의하세요.",
};

async function run(
  verdict,
  verifier = verificationModel,
  reportedVerifier = verificationModel,
) {
  const requests = [];
  const analyzer = createErrorAnalyzer({
    apiKey: "test",
    model: analysisModel,
    verificationModel: verifier,
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      const message =
        requests.length === 1
          ? {
              tool_calls: [
                {
                  id: "call",
                  type: "function",
                  function: { name: "get_diagnostics", arguments: "{}" },
                },
              ],
            }
          : { content: JSON.stringify(body.tools ? candidate : verdict) };
      return Response.json({
        model: body.tools ? analysisModel : reportedVerifier,
        choices: [
          {
            message,
            finish_reason: message.tool_calls ? "tool_calls" : "stop",
          },
        ],
      });
    },
  });
  const result = await analyzer.analyze(snapshot, {
    invokeTool: async () => ({
      ok: true,
      data: {
        items: [
          {
            file: "main.py",
            severity: "errors",
            message: "NameError: x is not defined",
            line: 1,
          },
        ],
      },
    }),
  });
  return { result, requests };
}

test("독립 검증 통과 후에만 원인 반환", async () => {
  const { result, requests } = await run({ supported: true });
  assert.equal(result.validationStatus, "verified");
  assert.equal(result.estimatedCause, candidate.estimatedCause);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].model, verificationModel);
  assert.equal(Object.hasOwn(requests[2], "tools"), false);
  assert.equal(
    JSON.parse(requests[2].messages[1].content).estimatedCause,
    candidate.estimatedCause,
  );
});

test("검증 거부는 기존 추정 유지·경고 상태 반환, 잘못된 모델 식별자는 원인 반환 금지", async () => {
  const rejected = await run(
    { supported: false },
    verificationModel,
    verificationModel,
  );
  assert.equal(rejected.result.validationStatus, "semantic_rejected");
  assert.equal(rejected.result.estimatedCause, candidate.estimatedCause);
  assert.equal(rejected.result.solution, candidate.solution);
  assert.equal(
    rejected.result.reasoning,
    "검증 모델이 해당 분석 결과를 승인하지 않았습니다.",
  );
  for (const [verdict, identity] of [
    [{ supported: true }, analysisModel],
    [{ unexpected: true }, verificationModel],
  ]) {
    const { result } = await run(verdict, verificationModel, identity);
    assert.equal(result.estimatedCause, null);
    assert.notEqual(result.validationStatus, "verified");
  }
});

test("검증 모델 누락 또는 동일 계열이면 외부 호출 금지", async () => {
  for (const model of ["", analysisModel]) {
    const { result, requests } = await run({ supported: true }, model);
    assert.equal(result.estimatedCause, null);
    assert.equal(requests.length, 0);
  }
});
