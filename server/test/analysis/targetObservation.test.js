import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";
import { normalizeWorkSnapshot } from "../../src/repositories/studentTelemetry.js";
import {
  buildEventEvidence,
  createEvidenceContext,
  hasTargetObservation,
  registerEvidence,
} from "../../src/services/analysisEvidence.js";

const makeSnapshot = (exitCode, executionId = randomUUID()) => ({
  dashboardVersion: 1,
  id: randomUUID(),
  capturedAt: "2026-12-31T01:03:00.000Z",
  trigger: "terminal_error",
  analysisTarget: { id: executionId, kind: "terminal_error", executionId },
  terminalErrorExecution: {
    executionId,
    at: "2026-12-31T01:00:00.000Z",
    command: "custom-tool input.data",
    cwd: "/workspace/lab",
    exitCode,
    output: "입력 자료를 읽지 못해 처리를 진행할 수 없습니다",
  },
});

test("exact terminal observation reaches the separate verifier without an error pattern, exit code or 60-second limit", async () => {
  for (const exitCode of [0, null, 1]) {
    const snapshot = normalizeWorkSnapshot(makeSnapshot(exitCode));
    assert.equal(snapshot.terminalErrorExecution.exitCode, exitCode);
    const requests = [];
    const analyzer = createErrorAnalyzer({
      apiKey: "test",
      model: "openai/gpt-6-luna",
      verificationModel: "openai/gpt-5.4",
      modelPreflight: async ({ analysisModel, verificationModel }) => ({
        analysis: [analysisModel],
        verification: [verificationModel],
      }),
      fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body);
        requests.push(body);
        const verifying = !body.tools;
        if (verifying) {
          const { additionalObservations } = JSON.parse(
            body.messages[1].content,
          );
          const observed = additionalObservations.observations.flatMap(
            (entry) => entry.items,
          );
          assert.ok(
            observed.some(
              (item) =>
                item.kind === "terminal" &&
                item.targetMatched === true &&
                item.exitCode === exitCode &&
                item.text.includes("입력 자료"),
            ),
          );
          assert.ok(
            observed.some((item) => item.text === "custom-tool input.data"),
          );
        }
        return Response.json({
          model: verifying ? "openai/gpt-5.4" : "openai/gpt-6-luna",
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: JSON.stringify(
                  verifying
                    ? { supported: true }
                    : {
                        errorType: "io",
                        estimatedCause: "입력 자료를 읽지 못함",
                        solution: "입력 파일 경로와 접근 권한을 확인하세요.",
                      },
                ),
              },
            },
          ],
        });
      },
    });
    const result = await analyzer.analyze(snapshot, {
      eventSnapshot: snapshot,
      invokeTool: async () => assert.fail("snapshot suffices"),
    });
    assert.equal(result.validationStatus, "verified");
    assert.equal(requests.length, 2);
  }
});

test("an unrelated execution or accumulated transcript is not a target observation", () => {
  const snapshot = makeSnapshot(0);
  const context = createEvidenceContext(buildEventEvidence(snapshot));
  for (const record of [
    { ...snapshot.terminalErrorExecution, executionId: randomUUID() },
    { ...snapshot.terminalErrorExecution, transcript: true },
  ]) {
    const registry = Object.create(null);
    registerEvidence(
      registry,
      "T1",
      "get_terminal_execution",
      { records: [record] },
      context,
    );
    assert.equal(hasTargetObservation(registry), false);
  }
  assert.equal(
    normalizeWorkSnapshot({
      ...snapshot,
      terminalErrorExecution: {
        ...snapshot.terminalErrorExecution,
        executionId: randomUUID(),
      },
    }).terminalErrorExecution,
    undefined,
  );
});

test("the Agent queries the matching execution and semantic rejection is not bypassed by a matching ID", async () => {
  const snapshot = makeSnapshot(0);
  const execution = snapshot.terminalErrorExecution;
  delete snapshot.terminalErrorExecution;
  const calls = [];
  let rounds = 0;
  const analyzer = createErrorAnalyzer({
    apiKey: "test",
    model: "openai/gpt-6-luna",
    verificationModel: "openai/gpt-5.4",
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      rounds++;
      const verifying = !request.tools;
      if (verifying) {
        const data = JSON.parse(request.messages[1].content);
        assert.match(JSON.stringify(data.additionalObservations), /정상 종료/);
      }
      const message =
        rounds === 1
          ? {
              tool_calls: [
                {
                  id: "call-1",
                  type: "function",
                  function: {
                    name: "get_terminal_execution",
                    arguments: "{}",
                  },
                },
              ],
            }
          : {
              content: JSON.stringify(
                verifying
                  ? { supported: false, reasonCode: "contradiction" }
                  : {
                      errorType: "io",
                      estimatedCause: "입력 파일 누락",
                      solution: "파일을 복구하세요.",
                    },
              ),
            };
      return Response.json({
        model: verifying ? "openai/gpt-5.4" : "openai/gpt-6-luna",
        choices: [
          { finish_reason: rounds === 1 ? "tool_calls" : "stop", message },
        ],
      });
    },
  });
  const result = await analyzer.analyze(snapshot, {
    eventSnapshot: snapshot,
    invokeTool: async (name, args) => {
      calls.push({ name, args });
      return {
        ok: true,
        data: { records: [{ ...execution, output: "정상 종료" }] },
      };
    },
  });
  assert.deepEqual(calls, [
    {
      name: "get_terminal_execution",
      args: { executionId: execution.executionId },
    },
  ]);
  assert.equal(result.validationStatus, "semantic_rejected");
});
