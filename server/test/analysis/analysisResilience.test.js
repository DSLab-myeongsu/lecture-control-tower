import test from "node:test";
import assert from "node:assert/strict";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";

const eventSnapshot = {
  dashboardVersion: 1,
  trigger: "diagnostic_error",
  triggerFile: "app.py",
  capturedAt: "2026-12-24T06:00:00.000Z",
  diagnostics: [
    {
      diagnosticId: "d1",
      file: "app.py",
      severity: "errors",
      line: 3,
      column: 1,
      message: "NameError: name 'x' is not defined",
    },
  ],
  sources: [
    {
      file: "app.py",
      content: "def main():\n    return x\nmain()\n",
      startLine: 1,
      totalLines: 3,
      truncated: false,
    },
  ],
};

function mockResponse(
  model,
  content,
  { status = 200, finishReason = "stop" } = {},
) {
  return new Response(
    JSON.stringify({
      model,
      choices: [
        {
          finish_reason: finishReason,
          message: { role: "assistant", content },
        },
      ],
      usage: { prompt_tokens: 100 },
    }),
    { status, headers: { "Content-Type": "application/json" } },
  );
}

const modelPreflight = async () => ({
  analysis: ["openai/gpt-6-luna"],
  verification: ["anthropic/claude-4-sonnet"],
});

test("semantic_rejected 결과는 재분석 후 2차 검증 실패 시에도 보존된다", async () => {
  let step = 0;
  const analyzer = createErrorAnalyzer({
    apiKey: "test-key",
    model: "openai/gpt-6-luna",
    verificationModel: "anthropic/claude-4-sonnet",
    modelPreflight,
    maxAnalysisRounds: 6,
    fetchImpl: async () => {
      step++;
      if (step === 1) {
        return mockResponse(
          "openai/gpt-6-luna",
          JSON.stringify({
            errorType: "reference",
            estimatedCause: "변수 x가 선언되지 않은 상태에서 참조되었습니다.",
            solution: "변수 x를 먼저 정의하세요.",
          }),
        );
      }
      if (step === 2) {
        return mockResponse(
          "anthropic/claude-4-sonnet",
          JSON.stringify({
            supported: false,
            reasonCode: "context_missing",
            additionalData: ["관련 파일의 소스 조회"],
          }),
        );
      }
      // 2차 분석 결과
      if (step === 3) {
        return mockResponse(
          "openai/gpt-6-luna",
          JSON.stringify({
            errorType: "reference",
            estimatedCause: "변수 x가 초기화되지 않았습니다.",
            solution: "x에 값을 할당하세요.",
          }),
        );
      }
      // 2차 검증 요청 실패 (잘못된 응답)
      return mockResponse("anthropic/claude-4-sonnet", "not-json");
    },
  });

  const result = await analyzer.analyze(
    {
      id: "snap-1",
      trigger: "diagnostic_error",
      capturedAt: eventSnapshot.capturedAt,
    },
    {
      eventSnapshot,
      invokeTool: async () => ({
        ok: true,
        data: { file: "app.py", content: "return x" },
      }),
    },
  );

  assert.equal(result.validationStatus, "semantic_rejected");
  assert.equal(result.errorType, "reference");
  assert.equal(
    result.estimatedCause,
    "변수 x가 선언되지 않은 상태에서 참조되었습니다.",
  );
  assert.equal(result.solution, "변수 x를 먼저 정의하세요.");
  assert.equal(
    result.reasoning,
    "검증 모델이 해당 분석 결과를 승인하지 않았습니다.",
  );
});

test("검증 모델 요청에는 분석용 reasoningEffort가 전파되지 않고 trigger 맥락이 포함된다", async () => {
  const requests = [];
  const analyzer = createErrorAnalyzer({
    apiKey: "test-key",
    model: "openai/gpt-6-luna",
    verificationModel: "anthropic/claude-4-sonnet",
    reasoningEffort: "high",
    modelPreflight,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (requests.length === 1) {
        return mockResponse(
          "openai/gpt-6-luna",
          JSON.stringify({
            errorType: "reference",
            estimatedCause: "변수 x가 정의되지 않았습니다.",
            solution: "x를 정의하세요.",
          }),
        );
      }
      return mockResponse(
        "anthropic/claude-4-sonnet",
        JSON.stringify({ supported: true }),
      );
    },
  });

  const result = await analyzer.analyze(
    {
      id: "snap-2",
      trigger: "diagnostic_error",
      capturedAt: eventSnapshot.capturedAt,
    },
    {
      eventSnapshot,
      invokeTool: async () => ({ ok: true, data: {} }),
    },
  );

  assert.equal(result.validationStatus, "verified");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].reasoning, { effort: "high" });
  assert.equal(requests[1].reasoning, undefined);
  const verifierPayload = JSON.parse(requests[1].messages[1].content);
  assert.equal(verifierPayload.trigger, "diagnostic_error");
});

test("재분석 후 모델이 명시적으로 estimatedCause: null을 반환하면 이전 거부 가설로 덮어쓰지 않는다", async () => {
  let step = 0;
  const analyzer = createErrorAnalyzer({
    apiKey: "test-key",
    model: "openai/gpt-6-luna",
    verificationModel: "anthropic/claude-4-sonnet",
    modelPreflight,
    maxAnalysisRounds: 6,
    fetchImpl: async () => {
      step++;
      if (step === 1) {
        return mockResponse(
          "openai/gpt-6-luna",
          JSON.stringify({
            errorType: "reference",
            estimatedCause: "변수 x가 선언되지 않은 상태에서 참조되었습니다.",
            solution: "변수 x를 먼저 정의하세요.",
          }),
        );
      }
      if (step === 2) {
        return mockResponse(
          "anthropic/claude-4-sonnet",
          JSON.stringify({
            supported: false,
            reasonCode: "insufficient_evidence",
            additionalData: ["관련 파일의 소스 조회"],
          }),
        );
      }
      return mockResponse(
        "openai/gpt-6-luna",
        JSON.stringify({
          errorType: "unknown",
          estimatedCause: null,
          solution: "",
        }),
      );
    },
  });

  const result = await analyzer.analyze(
    {
      id: "snap-3",
      trigger: "diagnostic_error",
      capturedAt: eventSnapshot.capturedAt,
    },
    {
      eventSnapshot,
      invokeTool: async () => ({
        ok: true,
        data: { file: "app.py", content: "return x" },
      }),
    },
  );

  assert.equal(result.validationStatus, "insufficient");
  assert.equal(result.estimatedCause, null);
  assert.equal(
    result.reasoning,
    "현재 수강생의 실습 상황을 다시 확인해 주세요.",
  );
});
