import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";
import {
  createEvidenceContext,
  registerEvidence,
  verifyEvidence,
  buildVerificationEvidence,
  buildVerificationSupplement,
} from "../../src/services/analysisEvidence.js";

const snapshot = {
  dashboardVersion: 1,
  id: randomUUID(),
  capturedAt: new Date().toISOString(),
  trigger: "diagnostic_error",
  triggerFile: "main.py",
  diagnostics: [
    {
      file: "main.py",
      severity: "errors",
      line: 8,
      message: "NameError: x is not defined",
    },
  ],
  sources: [
    { file: "main.py", content: "UNCITED_SOURCE\nprint(x)", startLine: 1 },
  ],
};
const candidate = {
  errorType: "resource",
  estimatedCause: "GPU 메모리 부족",
  solution: "배치 크기를 줄이고 메모리를 해제한 뒤 다시 실행하세요.",
};
const completion = (message, finish_reason = "stop") =>
  Response.json({
    model: /"supported"/.test(message.content ?? "")
      ? "openai/gpt-5.4"
      : "openai/gpt-6-luna",
    choices: [{ message, finish_reason }],
  });

async function runCandidate({
  verdict,
  estimate = candidate,
  verify = true,
  toolName = "get_workspace_info",
  toolData = { trusted: true, folders: [{ name: "UNCITED_FOLDER" }] },
} = {}) {
  const requests = [],
    responses = [];
  let toolInvocations = 0;
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-6-luna",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (!body.tools) {
        assert.equal(verify, true, "Unnecessary verification request");
        return typeof verdict === "function"
          ? verdict()
          : completion({ content: JSON.stringify(verdict) });
      }
      if (requests.length === 1)
        return completion(
          {
            tool_calls: [
              {
                id: "call",
                type: "function",
                function: { name: toolName, arguments: "{}" },
              },
            ],
          },
          "tool_calls",
        );
      return completion({ content: JSON.stringify(estimate) });
    },
  });
  const result = await analyzer.analyze(snapshot, {
    eventSnapshot: snapshot,
    invokeTool: async () => {
      toolInvocations++;
      return { ok: true, data: toolData };
    },
    journal: {
      request: async () => {},
      response: async (entry) => responses.push(entry),
    },
  });
  return { result, requests, responses, toolInvocations };
}

test("semantic rejection preserves the original candidate with a rejection status", async () => {
  const { result, requests, responses, toolInvocations } = await runCandidate({
    verdict: { supported: false },
  });
  assert.equal(result.errorType, candidate.errorType);
  assert.equal(result.estimatedCause, candidate.estimatedCause);
  assert.equal(result.solution, candidate.solution);
  assert.equal(result.reasoning, "검증 모델이 해당 분석 결과를 승인하지 않았습니다.");
  assert.equal(requests.length, 3);
  assert.equal(toolInvocations, 1);
  const verification = requests.at(-1);
  assert.equal(Object.hasOwn(verification, "tools"), false);
  assert.equal(Object.hasOwn(verification, "tool_choice"), false);
  assert.deepEqual(verification.provider, requests[0].provider);
  const input = JSON.parse(verification.messages[1].content);
  assert.equal(input.errorType, candidate.errorType);
  assert.equal(input.estimatedCause, candidate.estimatedCause);
  assert.equal(input.solution, candidate.solution);
  assert.match(JSON.stringify(input.additionalObservations), /UNCITED_SOURCE/);
  assert.match(JSON.stringify(input.additionalObservations), /UNCITED_FOLDER/);
  assert.equal(responses[1].validationStatus, "pending_semantic_verification");
  assert.equal(responses[1].response, null);
  assert.equal(responses[2].validationStatus, "semantic_rejected");
  assert.equal(responses[2].stage, "verification");
  assert.deepEqual(responses[2].response, result);
});

test("only an affirmative, complete verifier verdict publishes the original candidate", async () => {
  const estimate = {
    ...candidate,
    errorType: "reference",
    estimatedCause: "정의되지 않은 변수 x 참조",
    solution: "변수 x를 먼저 정의한 뒤 다시 실행하세요.",
  };
  const { result, responses } = await runCandidate({
    estimate,
    verdict: { supported: true },
  });
  assert.equal(result.errorType, estimate.errorType);
  assert.equal(result.estimatedCause, estimate.estimatedCause);
  assert.equal(result.solution, estimate.solution);
  assert.equal(responses.at(-1).validationStatus, "verified");
  assert.deepEqual(responses.at(-1).response, result);
});

test("malformed, truncated, filtered, unexpected-tool and ambiguous verifications fail closed", async () => {
  const verdicts = [
    () => completion({ content: "yes" }),
    () => completion({ content: '{"supported":"true"}' }),
    () => completion({ content: '{"supported":true,"extra":false}' }),
    () => completion({ content: '{"supported":true}' }, "length"),
    () => completion({ content: '{"supported":true}' }, "content_filter"),
    () =>
      completion({
        content: '{"supported":true}',
        tool_calls: [{ id: "unexpected" }],
      }),
    () => new Response("unavailable", { status: 404 }),
  ];
  for (const verdict of verdicts) {
    const { result, toolInvocations, responses } = await runCandidate({
      verdict,
    });
    assert.equal(result.estimatedCause, null);
    assert.equal(toolInvocations, 1);
    assert.notEqual(responses.at(-1).validationStatus, "verified");
    assert.ok(responses.every((entry) => !entry.response?.estimatedCause));
  }
});

test("analysis without any error anchor is rejected locally before verification", async () => {
  const emptySnapshot = {
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    trigger: "file_saved",
    triggerFile: "main.py",
    diagnostics: [],
    sources: [{ file: "main.py", content: "print(1)", startLine: 1 }],
  };
  const requests = [];
  const responses = [];
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-6-luna",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (requests.length === 1)
        return completion(
          {
            tool_calls: [
              {
                id: "call",
                type: "function",
                function: { name: "get_workspace_info", arguments: "{}" },
              },
            ],
          },
          "tool_calls",
        );
      return completion({ content: JSON.stringify(candidate) });
    },
  });
  const result = await analyzer.analyze(emptySnapshot, {
    eventSnapshot: emptySnapshot,
    invokeTool: async () => ({ ok: true, data: { trusted: true } }),
    journal: {
      request: async () => {},
      response: async (entry) => responses.push(entry),
    },
  });
  assert.equal(requests.length, 2);
  assert.equal(responses.at(-1).validationStatus, "evidence_rejected");
  assert.equal(result.estimatedCause, null);
  assert.equal(responses.at(-1).response.estimatedCause, null);
  assert.equal(responses.at(-1).response.validationStatus, "evidence_rejected");
});

test("terminal error summaries cannot anchor an error but real failure lines still can", () => {
  const executionId = randomUUID();
  const context = createEvidenceContext({
    analysisTarget: { id: executionId, kind: "terminal_error", executionId },
  });
  for (const output of [
    "Error: 0 failures",
    "ERROR: 2 errors detected",
    "Error: no errors",
    "Errors: 1",
    "ValueError: invalid input",
  ]) {
    const registry = Object.create(null);
    registerEvidence(
      registry,
      "T1",
      "get_terminal_execution",
      { records: [{ executionId, exitCode: 1, output }] },
      context,
    );
    assert.equal(
      Boolean(verifyEvidence([{ id: "T1", quote: output }], registry)),
      output.startsWith("ValueError"),
      output,
    );
  }
});

test("terminal verification includes adjacent output and a bounded tail from only the cited failed execution", async () => {
  const executionId = randomUUID();
  const target = { id: executionId, kind: "terminal_error", executionId };
  const terminalSnapshot = {
    ...snapshot,
    trigger: "terminal_error",
    analysisTarget: target,
    diagnostics: [],
    sources: [],
  };
  const output =
    "Reading configuration\nValueError: invalid number\nRecovered from this error\n" +
    "x".repeat(5000) +
    "\nFinal failure: another operation failed";
  const requests = [];
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-6-luna",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (!body.tools) {
        const input = JSON.parse(body.messages[1].content);
        const obs = JSON.stringify(input.additionalObservations);
        assert.match(obs, /Reading configuration/);
        assert.match(obs, /another operation failed/);
        assert.doesNotMatch(
          JSON.stringify(input),
          /UNRELATED_EXECUTION|private-value/,
        );
        return completion({ content: '{"supported":false}' });
      }
      if (requests.length === 1)
        return completion(
          {
            tool_calls: [
              {
                id: "terminal-call",
                type: "function",
                function: {
                  name: "get_terminal_execution",
                  arguments: JSON.stringify({ executionId }),
                },
              },
            ],
          },
          "tool_calls",
        );
      return completion({
        content: JSON.stringify({
          ...candidate,
          evidence: [{ id: "T1", quote: "ValueError: invalid number" }],
        }),
      });
    },
  });
  const result = await agent.analyze(terminalSnapshot, {
    eventSnapshot: terminalSnapshot,
    invokeTool: async () => ({
      ok: true,
      observedAt: "2026-12-20T12:00:00.000Z",
      data: {
        records: [
          {
            executionId,
            exitCode: 1,
            output: "password=private-value\n" + output,
            truncated: true,
            outputIncomplete: true,
          },
          {
            executionId: randomUUID(),
            exitCode: 1,
            output: "ValueError: UNRELATED_EXECUTION",
          },
        ],
      },
    }),
  });
  assert.ok(result.estimatedCause);
  assert.equal(result.validationStatus, "semantic_rejected");
  assert.equal(requests.length, 3);
});

test("verification preserves event timing, collection and source limitations from the initial snapshot", async () => {
  const expectedEventAt = "2026-12-19T10:00:00.000Z";
  const laterSnapshot = {
    ...snapshot,
    capturedAt: "2026-12-19T10:01:00.000Z",
    collectionStatus: "partial",
    collectionIssues: [
      { item: "sources", reason: "observed_after_event", file: "main.py" },
    ],
    sources: [
      {
        file: "main.py",
        startLine: 1,
        totalLines: 40,
        content: "print(x)\n" + "a".repeat(4500),
        truncated: false,
      },
    ],
  };
  const requests = [];
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-6-luna",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (!body.tools) {
        const input = JSON.parse(body.messages[1].content);
        assert.deepEqual(input.eventTiming, {
          expectedEventAt,
          snapshotCapturedAt: laterSnapshot.capturedAt,
          observation: "later_snapshot",
        });
        assert.equal(input.eventCollection.status, "partial");
        assert.equal(input.eventCollection.selectionLimited, true);
        assert.equal(
          input.eventCollection.issues[0].reason,
          "observed_after_event",
        );
        assert.equal(input.eventTiming.observation, "later_snapshot");
        assert.equal(input.eventTiming.expectedEventAt, expectedEventAt);
        assert.equal(input.eventTiming.snapshotCapturedAt, laterSnapshot.capturedAt);
        return completion({ content: '{"supported":false}' });
      }
      if (requests.length === 1)
        return completion(
          {
            tool_calls: [
              {
                id: "call",
                type: "function",
                function: { name: "get_workspace_info", arguments: "{}" },
              },
            ],
          },
          "tool_calls",
        );
      return completion({
        content: JSON.stringify({
          ...candidate,
          evidence: [
            { id: "S1", quote: "NameError: x is not defined" },
            { id: "S1", quote: "print(x)" },
          ],
        }),
      });
    },
  });
  const result = await agent.analyze(laterSnapshot, {
    eventSnapshot: laterSnapshot,
    expectedEventAt,
    invokeTool: async () => ({ ok: true, data: { trusted: true } }),
  });
  assert.equal(result.validationStatus, "semantic_rejected");
  assert.equal(requests.length, 3);
});

test("new terminal failure formats are recognized only in the targeted nonzero execution", () => {
  const executionId = randomUUID();
  const context = createEvidenceContext({
    analysisTarget: { id: executionId, kind: "terminal_error", executionId },
  });
  const cases = [
    ["script.sh: line 2: foobar: command not found", true],
    ["/home/project/script.sh: 2: foobar: not found", true],
    ["curl: (6) Could not resolve host: example.invalid", true],
    ["curl: (7) Failed to connect to host", true],
    ["curl: (0) completed successfully", false],
    ["script.sh: line 2: successful command", false],
    [
      'Exception in thread "main" java.lang.NullPointerException: Cannot invoke method',
      true,
    ],
    ['Exception in thread "main" java.lang.AssertionError', true],
    [
      "Unhandled exception. System.InvalidOperationException: Invalid operation",
      true,
    ],
    ['Exception in thread "main" execution succeeded', false],
    ["Error: 0 failures", false],
    ["ordinary output", false],
  ];
  for (const [output, expected] of cases) {
    for (const [recordId, exitCode] of [
      [executionId, 1],
      [executionId, 0],
      [randomUUID(), 1],
    ]) {
      const registry = Object.create(null);
      registerEvidence(
        registry,
        "T1",
        "get_terminal_execution",
        { records: [{ executionId: recordId, exitCode, output }] },
        context,
      );
      assert.equal(
        Boolean(verifyEvidence([{ id: "T1", quote: output }], registry)),
        expected && recordId === executionId && exitCode !== 0,
        output,
      );
    }
  }
});

test("semantic verifier receives the status and identity of the exact matching objects", async () => {
  const toolData = {
    items: [
      {
        id: "ms-python.python",
        version: "2026.1",
        active: true,
        unrelatedField: "OMIT_ME",
      },
      { id: "other.extension", version: "1.0", active: false },
      { id: "third.extension", version: "2.0", active: true },
    ],
  };
  const estimate = {
    ...candidate,
    errorType: "configuration",
    estimatedCause: "Python 확장이 비활성화됨",
    solution: "Python 확장을 활성화하세요.",
  };
  const { result, requests } = await runCandidate({
    estimate,
    verdict: { supported: false },
    toolName: "get_extension_info",
    toolData,
  });
  const verification = requests.at(-1);
  const payload = JSON.parse(verification.messages[1].content);
  assert.doesNotMatch(JSON.stringify(verification), /OMIT_ME/);
  assert.match(JSON.stringify(payload.additionalObservations), /third.extension/);
  assert.equal(result.validationStatus, "semantic_rejected");
  assert.equal(result.estimatedCause, estimate.estimatedCause);
  assert.equal(result.solution, estimate.solution);
});

test("identical values retain every matching record without merging distinct fields", () => {
  const registry = Object.create(null);
  const context = createEvidenceContext(snapshot);
  registerEvidence(registry, "S1", "snapshot", snapshot, context);
  registerEvidence(
    registry,
    "T1",
    "get_extension_info",
    {
      items: [
        { id: "first.extension", version: "1.0", active: false },
        { id: "second.extension", version: "2.0", active: false },
        { id: "third.extension", version: "2.0", active: true },
      ],
    },
    context,
  );
  const references = verifyEvidence(
    [
      { id: "S1", quote: "NameError: x is not defined" },
      { id: "T1", quote: '"active":false' },
      { id: "T1", quote: "second.extension" },
    ],
    registry,
  );
  const [, status, identity] = buildVerificationEvidence(references, registry);
  assert.equal(status.recordMatchCount, 1);
  assert.equal(status.recordMatchesLimited, false);
  assert.deepEqual(
    status.recordMatches.map((match) => match.fields.id),
    ["second.extension"],
  );
  assert.equal(status.recordMatches[0].index, identity.recordMatches[0].index);
  assert.equal(identity.recordMatches[0].fields.version, "2.0");
});

test("current schema passes repeated object observations to semantic verification", async () => {
  const toolData = {
    items: Array.from({ length: 9 }, (_, index) => ({
      id: `extension.${index}`,
      version: "1.0",
      active: false,
    })),
  };
  const { result, requests } = await runCandidate({
    estimate: candidate,
    verdict: { supported: false },
    toolName: "get_extension_info",
    toolData,
  });
  assert.equal(requests.length, 3);
  assert.equal(result.validationStatus, "semantic_rejected");
  assert.equal(result.estimatedCause, candidate.estimatedCause);
});

test("record context is bounded, allowlisted and indicates redaction and truncation", () => {
  const registry = Object.create(null);
  const context = createEvidenceContext(snapshot);
  registerEvidence(registry, "S1", "snapshot", snapshot, context);
  registerEvidence(
    registry,
    "T1",
    "get_open_documents",
    {
      documents: [
        {
          file: "main.py",
          language: "python",
          dirty: false,
          lines: 12,
          privateField: "OMIT_ME",
        },
        {
          file: "other.py",
          language: "[REDACTED]" + "x".repeat(1200),
          dirty: true,
          lines: 15,
        },
      ],
    },
    context,
  );
  const references = verifyEvidence(
    [{ id: "S1", quote: "NameError: x is not defined" }, { id: "T1", quote: '"dirty":true' }],
    registry,
  );
  const [, evidence] = buildVerificationEvidence(references, registry);
  assert.equal(evidence.recordMatches[0].fields.file, "other.py");
  assert.equal(evidence.recordMatches[0].fields.language.length, 1000);
  assert.equal(evidence.recordMatches[0].limited, true);
  assert.equal(evidence.contextLimited, true);
  assert.equal(evidence.redactionMarkerObserved, true);
  assert.doesNotMatch(JSON.stringify(evidence), /OMIT_ME|main.py/);
});

test("independent verification sees uncited mid-execution recovery and later conflicting source", async () => {
  const executionId = randomUUID();
  const target = { id: executionId, kind: "terminal_error", executionId };
  const event = {
    ...snapshot,
    trigger: "terminal_error",
    analysisTarget: target,
    diagnostics: [],
    sources: [],
  };
  const output =
    "ValueError: invalid number\n" +
    "a".repeat(1400) +
    "\nRECOVERED_IN_MIDDLE\n" +
    "b".repeat(1400) +
    "\nRuntimeError: actual failure";
  let requests = 0;
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-6-luna",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests++;
      if (requests === 1)
        return completion(
          {
            tool_calls: [
              {
                id: "terminal",
                type: "function",
                function: {
                  name: "get_terminal_execution",
                  arguments: JSON.stringify({ executionId }),
                },
              },
              {
                id: "source",
                type: "function",
                function: {
                  name: "read_source_file",
                  arguments: '{"file":"main.py"}',
                },
              },
            ],
          },
          "tool_calls",
        );
      if (body.tools)
        return completion({
          content: JSON.stringify({
            ...candidate,
            evidence: [{ id: "T1", quote: "ValueError: invalid number" }],
          }),
        });
      const input = JSON.parse(body.messages[1].content);
      assert.equal(input.errorType, candidate.errorType);
      assert.match(
        JSON.stringify(input.additionalObservations),
        /RECOVERED_IN_MIDDLE/,
      );
      assert.match(
        JSON.stringify(input.additionalObservations),
        /CONFLICTING_SOURCE/,
      );
      assert.doesNotMatch(
        JSON.stringify(input.additionalObservations),
        /UNRELATED_EXECUTION|private-value/,
      );
      return completion({ content: '{"supported":false}' });
    },
  });
  const result = await agent.analyze(event, {
    eventSnapshot: event,
    invokeTool: async (name) => ({
      ok: true,
      observedAt: "2026-12-20T12:00:00.000Z",
      data:
        name === "get_terminal_execution"
          ? {
              records: [
                { executionId, exitCode: 1, output },
                {
                  executionId: randomUUID(),
                  exitCode: 1,
                  output: "UNRELATED_EXECUTION",
                },
              ],
            }
          : {
              file: "main.py",
              content: "password=private-value\n# CONFLICTING_SOURCE",
              startLine: 1,
            },
    }),
  });
  assert.equal(result.validationStatus, "semantic_rejected");
});

test("supplement preserves empty targeted diagnostic observations and reports bounded omissions", () => {
  const registry = Object.create(null);
  const context = createEvidenceContext(snapshot);
  registerEvidence(
    registry,
    "T1",
    "get_diagnostics",
    { items: [], nextOffset: null },
    context,
    "2026-12-20T12:00:00.000Z",
    { requested: { file: "main.py" } },
  );
  registerEvidence(
    registry,
    "T2",
    "get_extension_info",
    {
      items: Array.from({ length: 150 }, (_, index) => ({
        id: "extension." + index,
        version: "x".repeat(1000),
        active: true,
        private: "OMIT_ME",
      })),
    },
    context,
  );
  const supplement = buildVerificationSupplement(registry);
  assert.equal(supplement.observations[0].query.file, "main.py");
  assert.deepEqual(supplement.observations[0].summary, {
    returnedCount: 0,
    targetMatched: false,
    nextOffset: null,
  });
  assert.equal(supplement.observations[1].contextLimited, true);
  assert.equal(supplement.contextLimited, true);
  assert.doesNotMatch(JSON.stringify(supplement), /OMIT_ME/);
  assert.ok(JSON.stringify(supplement).length < 68000);
});

test("configuration evidence refuses legacy or wrong-file scope", async () => {
  for (const data of [
    { editor: { tabSize: 4 } },
    {
      scope: "file",
      file: "other.py",
      editor: { tabSize: 4 },
    },
    {
      scope: "unscoped",
      file: null,
      editor: { tabSize: 4 },
    },
  ]) {
    const { result, requests } = await runCandidate({
      estimate: candidate,
      verdict: { supported: false },
      toolName: "get_workspace_configuration",
      toolData: data,
    });
    const verificationInput = JSON.parse(requests.at(-1).messages[1].content);
    const failedConfig = verificationInput.additionalObservations.observations.find(
      (item) => item.source === "get_workspace_configuration",
    );
    assert.equal(failedConfig.status, "unavailable");
    assert.equal(failedConfig.failureReason, "configuration_scope_mismatch");
    assert.equal(result.validationStatus, "semantic_rejected");
  }
});

test("supplement reserves room for later error observations before broad tool context", () => {
  const registry = Object.create(null);
  const executionId = randomUUID();
  const context = createEvidenceContext({
    analysisTarget: { kind: "terminal_error", id: executionId, executionId },
  });
  for (let index = 1; index <= 6; index++) {
    registerEvidence(
      registry,
      "T" + index,
      "get_extension_info",
      {
        items: Array.from({ length: 150 }, (_, item) => ({
          id: "extension." + item,
          version: "x".repeat(1000),
          active: true,
        })),
      },
      context,
    );
  }
  registerEvidence(
    registry,
    "T7",
    "get_terminal_execution",
    {
      records: [
        {
          executionId,
          exitCode: 1,
          output:
            "ValueError: failure\n" +
            "x".repeat(7000) +
            "\nLATE_FAILURE_CONTEXT",
        },
      ],
    },
    context,
  );
  const supplement = buildVerificationSupplement(registry);
  assert.match(
    JSON.stringify(supplement.observations.at(-1)),
    /LATE_FAILURE_CONTEXT/,
  );
  assert.equal(supplement.contextLimited, true);
  assert.ok(JSON.stringify(supplement).length < 210000);
});

test("target terminal command and working directory remain citable context, never error anchors", () => {
  const executionId = randomUUID();
  const context = createEvidenceContext({
    analysisTarget: { kind: "terminal_error", executionId },
  });
  const registry = Object.create(null);
  registerEvidence(
    registry,
    "T1",
    "get_terminal_execution",
    {
      records: [
        {
          executionId,
          exitCode: 1,
          command: "python app.py",
          cwd: "/workspace/project",
          output:
            "ImportError: attempted relative import with no known parent package",
        },
        {
          executionId: randomUUID(),
          exitCode: 1,
          command: "python other.py",
          cwd: "/workspace/other",
          output: "ValueError: unrelated",
        },
      ],
    },
    context,
  );
  const primary = {
    id: "T1",
    quote:
      "ImportError: attempted relative import with no known parent package",
  };
  const command = { id: "T1", quote: "python app.py" };
  const cwd = { id: "T1", quote: "/workspace/project" };
  assert.equal(verifyEvidence([command, cwd], registry), null);
  assert.equal(
    verifyEvidence([primary, { id: "T1", quote: "python other.py" }], registry),
    null,
  );
  const refs = verifyEvidence([primary, command, cwd], registry);
  assert.ok(refs);
  const evidence = buildVerificationEvidence(refs, registry);
  assert.equal(evidence[0].command, command.quote);
  assert.equal(evidence[0].cwd, cwd.quote);
  assert.equal(evidence[1].anchor, false);
  const observations = JSON.stringify(buildVerificationSupplement(registry));
  assert.match(observations, /python app\.py/);
  assert.match(observations, /\/workspace\/project/);
  assert.doesNotMatch(observations, /python other\.py/);
});

test("other diagnostic occurrences remain visible to cross-verification without becoming citations", () => {
  const target = {
    kind: "diagnostic_error",
    file: "main.py",
    diagnosticId: "a".repeat(64),
  };
  const context = createEvidenceContext({
    analysisTarget: target,
    triggerFile: target.file,
  });
  const registry = Object.create(null);
  registerEvidence(
    registry,
    "T1",
    "get_diagnostics",
    {
      items: [
        {
          file: target.file,
          severity: "errors",
          diagnosticId: target.diagnosticId,
          message: "NameError: missing symbol",
        },
        {
          file: target.file,
          severity: "errors",
          diagnosticId: "b".repeat(64),
          message: "Import could not be resolved",
        },
        {
          file: "other.py",
          severity: "errors",
          diagnosticId: "c".repeat(64),
          message: "Other module failed",
        },
      ],
    },
    context,
  );
  const primary = { id: "T1", quote: "NameError: missing symbol" };
  const related = { id: "T1", quote: "Import could not be resolved" };
  assert.ok(verifyEvidence([primary], registry));
  assert.equal(verifyEvidence([primary, related], registry), null);
  const items = buildVerificationSupplement(registry).observations[0].items;
  const relatedItem = items.find((item) => item.text === related.quote);
  assert.equal(relatedItem.anchor, false);
  assert.equal(relatedItem.contextOnly, true);
  assert.equal(relatedItem.sameTargetFile, true);
  assert.equal(
    items.find((item) => item.file === "other.py").sameTargetFile,
    false,
  );
});

test("notebook source and execution observations preserve page boundaries and unknown coverage", () => {
  const registry = Object.create(null);
  const context = createEvidenceContext(snapshot);
  const file = "lab.ipynb";
  registerEvidence(
    registry,
    "T1",
    "get_notebook_cells",
    {
      file,
      cellCount: 10,
      nextOffset: 4,
      cells: [
        { index: 2, document: { source: "value = 1" } },
        { index: 3, document: { source: "print(value)" } },
      ],
    },
    context,
    null,
    { requested: { file, offset: 2 } },
  );
  registerEvidence(
    registry,
    "T2",
    "get_notebook_execution",
    {
      file,
      cellCount: 2,
      nextOffset: null,
      cells: [{ index: 0 }, { index: 1 }],
    },
    context,
    null,
    { requested: { file } },
  );
  registerEvidence(
    registry,
    "T3",
    "get_notebook_cells",
    {
      file,
      cells: [{ index: 0, document: { source: "value = 1" } }],
    },
    context,
    null,
    { requested: { file } },
  );
  const [partial, full, unknown] =
    buildVerificationSupplement(registry).observations;
  assert.deepEqual(partial.summary, {
    file,
    pageOffset: 2,
    cellCount: 10,
    returnedCount: 2,
    nextOffset: 4,
    pageLimited: true,
    cells: [{ index: 2 }, { index: 3 }],
  });
  assert.equal(partial.contextLimited, true);
  assert.equal(full.contextLimited, false);
  assert.equal(full.summary.pageLimited, false);
  assert.equal(unknown.summary.cellCount, null);
  assert.equal(unknown.contextLimited, true);
});

test("an insufficient model answer cannot publish unverified claims through explanation or additional data", async () => {
  const { result, requests, responses } = await runCandidate({
    estimate: {
      errorType: "unknown",
      estimatedCause: null,
      solution: "",
    },
    verify: false,
  });
  assert.equal(requests.length, 2);
  assert.equal(result.validationStatus, "insufficient");
  assert.equal(result.estimatedCause, null);
  assert.deepEqual(result.evidence, []);
  assert.doesNotMatch(JSON.stringify(result), /GPU/);
  assert.equal(result.reasoning, "현재 수강생의 실습 상황을 다시 확인해 주세요.");
  assert.deepEqual(result.additionalData, [
    "오류 재현 조건 및 원인 후보를 구분할 수 있는 추가 실행 결과",
  ]);
  assert.equal(responses.at(-1).response.estimatedCause, null);
  assert.equal(responses.at(-1).response.validationStatus, "insufficient");
});

test("failed tool observations are available to the verifier but cannot support a citation", async () => {
  let requestCount = 0;
  let verifierInput;
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-6-luna",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requestCount++;
      if (requestCount === 1)
        return completion(
          {
            tool_calls: [
              {
                id: "workspace",
                type: "function",
                function: { name: "get_workspace_info", arguments: "{}" },
              },
              {
                id: "source",
                type: "function",
                function: {
                  name: "read_source_file",
                  arguments: '{"file":"main.py","startLine":8}',
                },
              },
              {
                id: "settings",
                type: "function",
                function: {
                  name: "get_workspace_configuration",
                  arguments: "{}",
                },
              },
              {
                id: "unknown",
                type: "function",
                function: {
                  name: "UNTRUSTED_TOOL",
                  arguments: '{"file":"UNTRUSTED_ARGUMENT"}',
                },
              },
            ],
          },
          "tool_calls",
        );
      if (body.tools) return completion({ content: JSON.stringify(candidate) });
      verifierInput = JSON.parse(body.messages[1].content);
      return completion({ content: '{"supported":false}' });
    },
  });
  const result = await agent.analyze(snapshot, {
    eventSnapshot: snapshot,
    invokeTool: async (name) => {
      if (name === "get_workspace_info")
        return { ok: true, data: { trusted: true } };
      if (name === "read_source_file")
        return {
          ok: false,
          error:
            "Tool unavailable, invalid arguments, or workspace access denied.",
          data: "UNTRUSTED_FAILED_DATA",
        };
      if (name === "get_workspace_configuration")
        return { ok: true, data: { scope: "unscoped", file: null } };
      throw new Error("Unexpected tool");
    },
  });
  assert.equal(result.validationStatus, "semantic_rejected");
  const observations = verifierInput.additionalObservations.observations;
  const failures = observations.filter((item) => item.status === "unavailable");
  assert.deepEqual(
    failures.map((item) => [item.id, item.source, item.failureReason]),
    [
      ["T2", "read_source_file", "unavailable_or_access_denied"],
      ["T3", "get_workspace_configuration", "configuration_scope_mismatch"],
      ["T4", "unknown_tool", "invalid_or_unauthorized_call"],
    ],
  );
  assert.deepEqual(failures[0].query, { file: "main.py", startLine: 8 });
  assert.deepEqual(failures[1].query, { file: "main.py" });
  assert.deepEqual(failures[2].query, {});
  assert.ok(
    failures.every(
      (item) =>
        item.contextLimited &&
        item.items.length === 0 &&
        item.observedAt === null &&
        item.completedAt,
    ),
  );
  assert.equal(verifierInput.additionalObservations.contextLimited, true);
  assert.doesNotMatch(JSON.stringify(verifierInput), /UNTRUSTED/);
});

test("unavailable observations cannot satisfy literal citation checks", async () => {
  const { registerFailedObservation } =
    await import("../../src/services/analysisEvidence.js");
  const registry = Object.create(null);
  registerFailedObservation(
    registry,
    "T1",
    "read_source_file",
    { file: "main.py" },
    "timeout_or_cancelled",
    new Date().toISOString(),
  );
  assert.equal(
    verifyEvidence([{ id: "T1", quote: "timeout_or_cancelled" }], registry),
    null,
  );
  assert.equal(
    verifyEvidence([{ id: "T1", quote: "main.py" }], registry),
    null,
  );
  const supplement = buildVerificationSupplement(registry);
  assert.equal(
    supplement.observations[0].failureReason,
    "timeout_or_cancelled",
  );
  assert.equal(supplement.contextLimited, true);
});

test("insufficient result acknowledges unsuccessful tool observations without using model claims", async () => {
  let requestCount = 0;
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-6-luna",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async () => {
      if (++requestCount === 1)
        return completion(
          {
            tool_calls: [
              {
                id: "workspace",
                type: "function",
                function: { name: "get_workspace_info", arguments: "{}" },
              },
              {
                id: "source",
                type: "function",
                function: {
                  name: "read_source_file",
                  arguments: '{"file":"main.py"}',
                },
              },
            ],
          },
          "tool_calls",
        );
      return completion({
        content: JSON.stringify({
          errorType: "unknown",
          estimatedCause: null,
          solution: "",
        }),
      });
    },
  });
  const result = await agent.analyze(snapshot, {
    eventSnapshot: snapshot,
    invokeTool: async (name) => {
      if (name === "get_workspace_info")
        return { ok: true, data: { trusted: true } };
      throw new Error("private error");
    },
  });
  assert.equal(requestCount, 2);
  assert.equal(result.estimatedCause, null);
  assert.doesNotMatch(JSON.stringify(result), /unchecked|private error/);
});
