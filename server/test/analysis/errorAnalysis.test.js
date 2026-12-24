import { startLectureHttpTest } from "../../test-support/lectureHttp.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MAX_OUTPUT_TOKENS } from "../../src/services/analysisBudget.js";
import {
  createErrorAnalyzer,
  parseAnalysisResponse,
} from "../../src/services/errorAnalysis.js";

const makeStudent = (seatId) => ({ seatId, clientId: randomUUID() });
const makeSnapshot = () => ({
  dashboardVersion: 1,
  id: randomUUID(),
  capturedAt: new Date().toISOString(),
  trigger: "diagnostic_error",
  triggerFile: "main.py",
  activeFile: "main.py",
  tabs: ["main.py"],
  sources: [
    {
      file: "main.py",
      startLine: 1,
      totalLines: 2,
      content: 'password="hidden-value"\nprint(missing)',
    },
  ],
  diagnostics: [
    {
      file: "main.py",
      severity: "errors",
      message: "NameError: missing",
      line: 2,
      column: 7,
    },
  ],
  execution: { exitCode: 1 },
});

test("analysis is local, explicitly consented, session-scoped, cached, and redacted", async (t) => {
  const calls = [];
  const summary = {
    estimatedCause: "NameError: 변수가 정의되지 않았습니다.",
    solution: "main.py 2행에서 정의되지 않은 변수를 참조했습니다.",
    additionalData: [],
  };
  const fullResponse = JSON.stringify(summary);
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test-key",
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    budget: async () => null,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(
        JSON.stringify({
          model: "test/model",
          verificationModel: "openai/gpt-5.4",
          choices: [
            { message: { content: fullResponse }, finish_reason: "stop" },
          ],
        }),
      );
    },
  });
  const { post, get, read } = await startLectureHttpTest(t, {
    errorAnalyzer: analyzer,
  });
  const student = makeStudent("seat-1");
  const old = makeSnapshot();
  const snapshot = makeSnapshot();
  await post("student/connect", student);
  await post("student/work:sync", { ...student, workSnapshots: [old] });
  const analysisBody = { seatId: student.seatId, snapshotId: snapshot.id };
  assert.equal(
    (
      await post("dashboard/error-analysis", {
        ...analysisBody,
        snapshotId: old.id,
      })
    ).status,
    403,
  );
  await post("student/work:sync", {
    ...student,
    aiAnalysisAllowed: true,
    workSnapshots: [snapshot],
    telemetry: {
      summaryOnly: true,
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      diagnostics: { counts: { errors: 1 } },
    },
  });
  assert.equal(
    (
      await post("dashboard/error-analysis", {
        ...analysisBody,
        snapshotId: old.id,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await post("dashboard/error-analysis", analysisBody, {
        Origin: "https://external.example",
      })
    ).status,
    403,
  );
  const resultsPath = `dashboard/error-analysis?${new URLSearchParams(analysisBody)}`;
  const snapshotsPath = `dashboard/work-snapshots?seatId=${student.seatId}&view=list`;
  assert.deepEqual((await get(snapshotsPath)).aiResultSnapshotIds, []);
  assert.equal((await read(resultsPath)).status, 404);
  assert.equal(calls.length, 0);
  const first = await post("dashboard/error-analysis", analysisBody);
  const firstCallCount = calls.length;
  assert.ok(firstCallCount >= 1);
  assert.equal(first.status, 200);
  assert.equal(first.body.estimatedCause, null);
  assert.ok(first.body.reasoning.length);
  assert.equal(Object.hasOwn(first.body, "text"), false);
  assert.equal(first.body.truncated, false);
  assert.equal(first.body.snapshotId, snapshot.id);
  assert.deepEqual((await get(snapshotsPath)).aiResultSnapshotIds, [
    snapshot.id,
  ]);
  assert.deepEqual(await read(resultsPath), first);
  assert.equal(
    (await read(resultsPath, { Origin: "https://external.example" })).status,
    403,
  );
  assert.deepEqual(
    (await post("dashboard/error-analysis", analysisBody)).body,
    first.body,
  );
  assert.equal(calls.length, firstCallCount);
  const sent = JSON.parse(calls[0].options.body);
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(calls[0].options.headers.Authorization, "Bearer test-key");
  assert.equal(Object.hasOwn(sent, "max_tokens"), false);
  assert.equal(sent.max_completion_tokens, MAX_OUTPUT_TOKENS);
  assert.deepEqual(sent.provider, {
    data_collection: "deny",
    zdr: true,
    require_parameters: true,
  });
  assert.ok(!sent.messages[1].content.includes("hidden-value"));
  assert.ok(!sent.messages[1].content.includes(student.clientId));
  assert.match(sent.messages[1].content, /NameError/);
  assert.match(sent.messages[1].content, /S1/);
  const refreshed = await post("dashboard/error-analysis", {
    ...analysisBody,
    refresh: true,
  });
  assert.equal(refreshed.status, 200);
  assert.notEqual(refreshed.body.analysisId, first.body.analysisId);
  assert.ok(calls.length > firstCallCount);
  const refreshedCallCount = calls.length;
  await post("student/work:sync", { ...student, aiAnalysisAllowed: false });
  assert.deepEqual((await get(snapshotsPath)).aiResultSnapshotIds, []);
  assert.equal((await read(resultsPath)).status, 403);
  assert.equal(
    (await post("dashboard/error-analysis", analysisBody)).status,
    403,
  );

  await post("student/work:sync", { ...student, aiAnalysisAllowed: true });
  assert.equal((await get(snapshotsPath)).aiDiagnosableSnapshotId, null);
  assert.deepEqual((await get(snapshotsPath)).aiResultSnapshotIds, []);
  assert.equal((await read(resultsPath)).status, 403);
  assert.equal(
    (await post("dashboard/error-analysis", analysisBody)).status,
    403,
  );
  assert.equal(calls.length, refreshedCallCount);
  await post("student/disconnect", student);
  assert.equal((await read(resultsPath)).status, 404);
  assert.equal(
    (await post("dashboard/error-analysis", analysisBody)).status,
    404,
  );
});

test("OpenRouter HTTP errors do not expose response body or API key", async () => {
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "secret-test-key",
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async () => new Response("private response", { status: 401 }),
  });
  await assert.rejects(
    analyzer.analyze(makeSnapshot(), {
      invokeTool: async () => ({ ok: true }),
    }),
    (error) =>
      error.code === "http_401" &&
      !error.publicMessage.includes("private response"),
  );
});

test("structured analysis redacts secrets and requests data only for unknown causes", async () => {
  const summary = {
    estimatedCause: null,
    solution: "근거 부족",
    additionalData: ["실행 명령", 'password="hidden-value"'],
  };
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test-key",
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify(summary) },
              finish_reason: "stop",
            },
          ],
        }),
      ),
  });
  const result = parseAnalysisResponse(JSON.stringify(summary));
  assert.equal(result.estimatedCause, null);
  assert.equal(result.solution, "");
  assert.equal(result.errorType, "unknown");
});

test("truncated JSON after successful tool evidence is explicitly marked insufficient", async () => {
  let calls = 0;
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test-key",
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async () =>
      Response.json({
        choices: [
          ++calls === 1
            ? {
                message: {
                  tool_calls: [
                    {
                      id: "tool-1",
                      type: "function",
                      function: { name: "get_diagnostics", arguments: "{}" },
                    },
                  ],
                },
              }
            : {
                message: { content: '{"estimatedCause":' },
                finish_reason: "length",
              },
        ],
      }),
  });
  const result = await analyzer.analyze(makeSnapshot(), {
    invokeTool: async () => ({
      ok: true,
      data: { items: [{ message: "NameError" }] },
    }),
  });
  assert.equal(result.estimatedCause, null);
  assert.equal(result.truncated, true);
  assert.match(result.reasoning, /출력 토큰 제한/);
});

test("only the latest currently erroneous state permits new diagnosis; recovery blocks direct POST", async (t) => {
  let externalCalls = 0;
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    budget: async () => null,
    fetchImpl: async () => {
      externalCalls++;
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                estimatedCause: null,
                solution: "근거 부족",
                additionalData: ["오류"],
              }),
            },
          },
        ],
      });
    },
  });
  const { post, get, read } = await startLectureHttpTest(t, {
    errorAnalyzer: analyzer,
  });
  const student = makeStudent("seat-1");
  await post("student/connect", student);
  const baseTime = Date.now();
  const summary = (offset, errors, runtimeError = false) => ({
    summaryOnly: true,
    schemaVersion: 1,
    capturedAt: new Date(baseTime + offset).toISOString(),
    diagnostics: { counts: { errors } },
    runtimeError,
  });
  const snapshot = (offset, trigger, diagnostics = []) => ({
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date(baseTime + offset).toISOString(),
    trigger,
    diagnostics,
  });
  const sync = (telemetry, workSnapshots = []) =>
    post("student/work:sync", {
      ...student,
      telemetry,
      workSnapshots,
      aiAnalysisAllowed: true,
    });
  const list = () =>
    get(`dashboard/work-snapshots?seatId=${student.seatId}&view=list`);
  const diagnose = (item, refresh = false) =>
    post("dashboard/error-analysis", {
      seatId: student.seatId,
      snapshotId: item.id,
      refresh,
    });
  const normal = snapshot(1, "file_saved", [
    { file: "main.py", severity: "warnings", message: "warning" },
  ]);
  await sync(summary(2, 0), [normal]);
  assert.equal((await list()).aiDiagnosableSnapshotId, null);
  assert.equal((await diagnose(normal)).body.code, "NO_CURRENT_ERROR");
  assert.equal(externalCalls, 0);
  const diagnostic = snapshot(3, "diagnostic_error");
  await sync(summary(4, 1), [diagnostic]);
  assert.equal((await list()).aiDiagnosableSnapshotId, diagnostic.id);
  assert.equal((await diagnose(normal)).status, 409);
  assert.equal(externalCalls, 0);
  assert.equal((await diagnose(diagnostic)).status, 200);
  assert.equal(externalCalls, 2);
  await sync(summary(5, 0));
  assert.equal((await list()).aiDiagnosableSnapshotId, null);
  assert.equal(
    (await diagnose(diagnostic, true)).body.code,
    "NO_CURRENT_ERROR",
  );
  assert.equal(
    (
      await read(
        `dashboard/error-analysis?seatId=${student.seatId}&snapshotId=${diagnostic.id}`,
      )
    ).status,
    200,
  );
  await sync(summary(4, 1));
  assert.equal((await list()).aiDiagnosableSnapshotId, null);
  const runtime = snapshot(6, "terminal_error");
  await sync(summary(7, 0, true), [runtime]);
  assert.equal((await list()).aiDiagnosableSnapshotId, runtime.id);
  await sync(summary(8, 0, false));
  assert.equal((await list()).aiDiagnosableSnapshotId, null);
  assert.equal((await diagnose(runtime)).status, 409);
  assert.equal(externalCalls, 2);
});

test("truncated tool calls never execute, even if their arguments are valid", async () => {
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test-key",
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async () =>
      Response.json({
        choices: [
          {
            finish_reason: "length",
            message: {
              tool_calls: [
                {
                  id: "tool-1",
                  type: "function",
                  function: { name: "get_diagnostics", arguments: "{}" },
                },
              ],
            },
          },
        ],
      }),
  });
  const result = await analyzer.analyze(makeSnapshot(), {
    invokeTool: async () => assert.fail("truncated tool call executed"),
  });
  assert.equal(result.estimatedCause, null);
  assert.equal(result.truncated, true);
});

test("filtered and failed completions cannot dispatch tools or produce a diagnosis", async () => {
  for (const finishReason of ["content_filter", "error"]) {
    const analyzer = createErrorAnalyzer({
      modelPreflight: async ({ analysisModel, verificationModel }) => ({
        analysis: [analysisModel],
        verification: [verificationModel],
      }),
      apiKey: "test-key",
      model: "test/model",
      verificationModel: "openai/gpt-5.4",
      fetchImpl: async () =>
        Response.json({
          choices: [
            {
              finish_reason: finishReason,
              message: {
                tool_calls: [
                  {
                    id: "tool-1",
                    type: "function",
                    function: { name: "get_diagnostics", arguments: "{}" },
                  },
                ],
              },
            },
          ],
        }),
    });
    const result = await analyzer.analyze(makeSnapshot(), {
      invokeTool: async () => assert.fail("unfinished tool call executed"),
    });
    assert.equal(result.estimatedCause, null);
    assert.match(result.reasoning, /정상적으로 응답을 완료하지 못했습니다/);
  }
});

test("format recovery is bounded and requests a final-only response", async () => {
  const requests = [];
  const analyzer = createErrorAnalyzer({
    apiKey: "test-key",
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return Response.json({
        choices: [
          requests.length === 1
            ? { finish_reason: "length", message: { content: "{" } }
            : {
                finish_reason: "stop",
                message: {
                  content: JSON.stringify({
                    estimatedCause: null,
                    solution: "근거 부족",
                    additionalData: ["실행 명령"],
                  }),
                },
              },
        ],
      });
    },
  });
  const result = await analyzer.analyze(makeSnapshot(), {
    invokeTool: async () => assert.fail("unexpected tool call"),
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].tool_choice, "none");
  assert.equal(result.estimatedCause, null);
  assert.equal(result.truncated, false);
});
