import { makeClient } from "../../test-support/httpClient.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createLectureServer, fetch } from "../../test-support/studentAuth.js";
import { MAX_OUTPUT_TOKENS } from "../../src/services/analysisBudget.js";
import {
  createErrorAnalyzer,
  parseAnalysisResponse,
} from "../../src/services/errorAnalysis.js";

async function setup(t, errorAnalyzer) {
  const server = createLectureServer({ errorAnalyzer });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const client = makeClient(t, base.replace(/\/api$/, ""));
  return {
    post: client.post,
    dashboard: client.dashboard,
    async get(path) {
      return (await fetch(`${base}/${path}`)).json();
    },
    async read(path, headers = {}) {
      const response = await fetch(`${base}/${path}`, { headers });
      const data = await response.json();
      return { status: response.status, data, body: data };
    },
  };
}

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

test("student can cancel own pending or accepted call, cannot cancel stale or foreign calls, and can request again", async (t) => {
  const { post, get } = await setup(t);
  const student = makeStudent("seat-1");
  const other = makeStudent("seat-2");
  await post("student/connect", student);
  await post("student/connect", other);
  const first = (await post("student/help-request", student)).body.request;
  assert.equal(
    (await post("student/help-cancel", { ...other, id: first.id })).status,
    409,
  );
  assert.equal(
    (
      await post("student/help-cancel", {
        ...student,
        clientId: other.clientId,
        id: first.id,
      })
    ).status,
    403,
  );
  const cancelled = await post("student/help-cancel", {
    ...student,
    id: first.id,
  });
  assert.equal(cancelled.body.request.status, "cancelled");
  assert.ok(cancelled.body.request.cancelledAt);
  assert.equal(
    (await post("student/work:sync", student)).body.activeHelpRequestId,
    null,
  );
  assert.equal(
    (
      await post("dashboard/help-requests/start", {
        id: first.id,
        expectedRevision: first.revision,
      })
    ).status,
    409,
  );
  const second = (await post("student/help-request", student)).body.request;
  assert.notEqual(first.id, second.id);
  assert.equal(
    (await post("student/help-cancel", { ...student, id: first.id })).status,
    409,
  );
  await post("dashboard/help-requests/start", {
    id: second.id,
    expectedRevision: second.revision,
  });
  assert.equal(
    (await post("student/help-cancel", { ...student, id: second.id })).status,
    200,
  );
  assert.equal(
    (await post("dashboard/help-requests/complete", { id: second.id })).status,
    409,
  );
  assert.equal(
    (await get("dashboard/help-requests")).items.filter(
      (item) => item.status === "cancelled",
    ).length,
    2,
  );

  assert.equal(
    (await get("dashboard/logs")).filter(
      (item) => item.type === "help_cancelled",
    ).length,
    0,
  );
});

test("analysis is local, explicitly consented, session-scoped, cached, and redacted", async (t) => {
  const calls = [];
  const summary = {
    estimatedCause: "NameError: 변수가 정의되지 않았습니다.",
    reasoning: "main.py 2행에서 정의되지 않은 변수를 참조했습니다.",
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
    budget: async () => null,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(
        JSON.stringify({
          model: "test/model",
          choices: [
            { message: { content: fullResponse }, finish_reason: "stop" },
          ],
        }),
      );
    },
  });
  const { post, get, read } = await setup(t, analyzer);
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
  assert.equal(first.status, 200);
  assert.equal(first.body.estimatedCause, null);
  assert.ok(first.body.additionalData.length);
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
  assert.equal(calls.length, 1);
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
  assert.equal(calls.length, 2);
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
  assert.equal(calls.length, 2);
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
    reasoning: "근거 부족",
    additionalData: ["실행 명령", 'password="hidden-value"'],
  };
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test-key",
    model: "test/model",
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
  assert.equal(result.reasoning, "근거 부족");
  assert.deepEqual(result.additionalData, ["실행 명령"]);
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

test("online screen share is session scoped, local-view only, and stops without retaining a frame", async (t) => {
  const { post, dashboard, read } = await setup(t);
  const student = { seatId: "online-2", clientId: randomUUID() };
  await post("student/connect", student);
  const viewer = await dashboard();
  assert.equal(
    (await post("dashboard/screen-share/request", { seatId: student.seatId }))
      .status,
    200,
  );
  assert.ok((await post("student/work:sync", student)).body.screenShareInvite);
  assert.equal(
    (
      await post("student/screen-share/start", {
        ...student,
        clientId: randomUUID(),
      })
    ).status,
    403,
  );
  const { shareId } = (await post("student/screen-share/start", student)).body;
  assert.ok(shareId);
  viewer.emit("screen:subscribe", student.seatId);
  await post("dashboard/ping", { seatId: student.seatId });
  const frame = Buffer.from([255, 216, 255, 217]);
  const displayed = once(viewer, "screen:frame");
  assert.equal(
    (await post("student/screen-share/frame", { ...student, shareId, frame }))
      .status,
    200,
  );
  assert.deepEqual((await displayed)[0].frame, frame);
  assert.equal(
    (
      await read("dashboard/screen-share?seatId=online-2", {
        Origin: "https://other.example",
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await post("student/screen-share/frame", {
        ...student,
        shareId: "wrong",
        frame,
      })
    ).status,
    409,
  );
  const ended = once(viewer, "screen:ended");
  assert.equal(
    (await post("student/screen-share/stop", { ...student, shareId })).status,
    200,
  );
  assert.equal((await ended)[0].seatId, student.seatId);
  assert.equal(
    (await read("dashboard/screen-share?seatId=online-2")).status,
    404,
  );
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
                reasoning: "근거 부족",
                additionalData: ["오류"],
              }),
            },
          },
        ],
      });
    },
  });
  const { post, get, read } = await setup(t, analyzer);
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
                    reasoning: "근거 부족",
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
