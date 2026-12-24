import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createLectureServer, fetch } from "../../test-support/studentAuth.js";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";
import { createAgentToolBroker } from "../../src/services/agentToolBroker.js";
import contract from "../../src/services/vscodeTools.cjs";
import { createAnalysisBudget } from "../../src/services/analysisBudget.js";
const call = (name, args, id = "call-1") => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
const reply = (message) =>
  new Response(
    JSON.stringify({
      model: "anthropic/claude-haiku-5.5",
      choices: [
        { message, finish_reason: message.tool_calls ? "tool_calls" : "stop" },
      ],
    }),
    { status: 200 },
  );
const verificationReply = () =>
  Response.json({
    model: "openai/gpt-5.4",
    choices: [
      {
        finish_reason: "stop",
        message: { content: JSON.stringify({ supported: true }) },
      },
    ],
  });
const final = {
  estimatedCause: "정의되지 않은 변수",
  solution: "누락된 변수를 선언하거나 이름을 수정하세요.",
  additionalData: [],
  evidence: [{ id: "T1", quote: "NameError" }],
};
const diagnosticData = () => ({
  items: [
    { file: "main.py", severity: "errors", message: "NameError", line: 1 },
  ],
});
const opts = {
  apiKey: "test-key",
  model: "anthropic/claude-haiku-5.5",
  verificationModel: "openai/gpt-5.4",
  budget: async () => null,
  countTokens: async () => ({ inputTokens: 1 }),
};
test("registry rejects arbitrary execution and unknown argument keys", () => {
  assert.equal(contract.tools.length, 18);
  assert.equal(
    contract.validateCall("get_terminal_execution", {
      executionId: randomUUID(),
    }),
    true,
  );
  assert.equal(
    contract.validateCall("get_terminal_execution", { executionId: 123 }),
    false,
  );
  assert.equal(
    contract.validateCall("get_diagnostics", { scope: "captured" }),
    false,
  );
  assert.equal(
    contract.validateCall("read_source_file", {
      file: "main.py",
      lineCount: 200,
    }),
    true,
  );
  for (const [name, args] of [
    ["executeCommand", {}],
    ["read_source_file", { file: "main.py", lineCount: 201 }],
    ["get_diagnostics", { __proto__: null, extra: true }],
    ["read_source_file", {}],
  ])
    assert.equal(contract.validateCall(name, args), false);
});
test("agent does not send unselected snapshot content, then selects additional tools based on results", async () => {
  const requests = [],
    invoked = [],
    journal = [];
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (!body.tools) return verificationReply();
      if (requests.length === 1)
        return reply({ tool_calls: [call("get_diagnostics", {})] });
      if (requests.length === 2)
        return reply({
          tool_calls: [call("read_source_file", { file: "main.py" }, "call-2")],
        });
      return reply({ content: JSON.stringify(final) });
    },
  });
  const result = await agent.analyze(
    { id: "snapshot", sources: [{ content: "DO_NOT_SEND" }] },
    {
      invokeTool: async (name, args) => {
        invoked.push([name, args]);
        return {
          ok: true,
          data:
            name === "get_diagnostics"
              ? diagnosticData()
              : { file: "main.py", content: "print(missing)" },
        };
      },
      journal: {
        request: async (entry) => journal.push(entry.requestBody),
        response: async () => {},
      },
    },
  );
  assert.equal(result.estimatedCause, final.estimatedCause);
  assert.equal(requests.length, 4);
  assert.equal(invoked.length, 2);
  assert.ok(!JSON.stringify(requests).includes("DO_NOT_SEND"));
  assert.ok(!JSON.stringify(requests[0]).includes("NameError"));
  assert.equal(requests[1].messages.at(-1).tool_call_id, "call-1");
  assert.match(requests[2].messages.at(-1).content, /print\(missing\)/);
  assert.equal(journal.length, 4);
});
test("unknown tool is never invoked; no successful evidence means no conclusion", async () => {
  let count = 0;
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    fetchImpl: async () =>
      ++count === 1
        ? reply({ tool_calls: [call("executeCommand", {})] })
        : reply({ content: JSON.stringify(final) }),
  });
  const result = await agent.analyze(
    { id: "snapshot" },
    { invokeTool: () => assert.fail("unsafe tool executed") },
  );
  assert.equal(result.estimatedCause, null);
});
test("follow-up token approval resumes the exact pending request without repeating tools or calls", async () => {
  const requests = [],
    invoked = [];
  const budget = createAnalysisBudget({
    countTokens: async (messages) => ({
      inputTokens: messages.some((message) => message.role === "tool")
        ? 120
        : 50,
      countingMethod: "test",
    }),
    lookupPricing: async () => null,
  });
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    budget,
    fetchImpl: async (_url, options) => {
      requests.push(options.body);
      if (!JSON.parse(options.body).tools) return verificationReply();
      return requests.length === 1
        ? reply({ tool_calls: [call("get_diagnostics", {})] })
        : reply({ content: JSON.stringify(final) });
    },
  });
  const scope = {
    seatId: "seat-1",
    runId: "run",
    sessionId: "session",
    getMaxInputTokens: () => 100,
    getMaxTotalInputTokens: () => 150,
    invokeTool: async (name) => {
      invoked.push(name);
      return { ok: true, data: diagnosticData() };
    },
  };
  const snapshot = { id: "snapshot" };
  const paused = await agent.analyze(snapshot, scope);
  assert.equal(requests.length, 1);
  assert.equal(invoked.length, 1);
  assert.equal(paused.budgetWarning.inputTokens, 120);
  assert.equal(paused.budgetWarning.cumulativeInputTokens, 50);
  assert.equal(paused.budgetWarning.projectedTotalInputTokens, 170);
  assert.equal(paused.budgetWarning.exceedsTotal, true);
  assert.equal(paused.budgetWarning.exceedsRequest, true);
  const confirmationToken = paused.budgetWarning.confirmationToken;
  await assert.rejects(
    agent.analyze(snapshot, {
      ...scope,
      sessionId: "different",
      confirmationToken,
    }),
    { code: "approval_expired" },
  );
  const verificationPaused = await agent.analyze(snapshot, {
    ...scope,
    confirmationToken,
  });
  assert.equal(verificationPaused.budgetWarning.stage, "verification");
  assert.equal(verificationPaused.budgetWarning.cumulativeInputTokens, 170);
  assert.equal(requests.length, 2);
  const result = await agent.analyze(snapshot, {
    ...scope,
    confirmationToken: verificationPaused.budgetWarning.confirmationToken,
  });
  assert.equal(result.estimatedCause, final.estimatedCause);
  assert.equal(result.cumulativeEstimatedInputTokens, 220);
  assert.equal(requests.length, 3);
  assert.equal(invoked.length, 1);
  assert.match(requests[1], /NameError/);
  await assert.rejects(
    agent.analyze(snapshot, { ...scope, confirmationToken }),
    { code: "approval_expired" },
  );
});
test("cumulative input cap counts each retry, and cancellation invalidates paused analysis", async () => {
  const requests = [];
  const budget = createAnalysisBudget({
    countTokens: async () => ({ inputTokens: 80, countingMethod: "test" }),
    lookupPricing: async () => null,
  });
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    budget,
    retrySleep: async () => {},
    fetchImpl: async (_url, options) => {
      requests.push(options.body);
      return new Response("{}", { status: 429 });
    },
  });
  const scope = {
    seatId: "seat-1",
    runId: "run",
    sessionId: "session",
    getMaxInputTokens: () => 100,
    getMaxTotalInputTokens: () => 100,
    invokeTool: async () => assert.fail("unexpected tool"),
  };
  const snapshot = { id: "snapshot" };
  const paused = await agent.analyze(snapshot, scope);
  const warning = paused.budgetWarning;
  assert.equal(requests.length, 1);
  assert.equal(warning.attempt, 2);
  assert.equal(warning.exceedsRequest, false);
  assert.equal(warning.exceedsTotal, true);
  assert.equal(warning.projectedTotalInputTokens, 160);
  agent.cancelApproval(warning.confirmationToken, {
    ...scope,
    snapshotId: snapshot.id,
  });
  await assert.rejects(
    agent.analyze(snapshot, {
      ...scope,
      confirmationToken: warning.confirmationToken,
    }),
    { code: "approval_expired" },
  );
  assert.equal(requests.length, 1);
});
test("broker binds results to exact student and request ID and cancels on disconnect", async () => {
  const broker = createAgentToolBroker(),
    student = {},
    other = {};
  let permitted = true;
  const promise = broker.invoke(
    student,
    "get_diagnostics",
    {},
    () => permitted,
  );
  const job = broker.next(student);
  assert.equal(broker.next(other), null);
  assert.equal(broker.submit(other, job.id, { ok: true }), false);
  assert.equal(broker.submit(student, "wrong", { ok: true }), false);
  assert.equal(broker.submit(student, job.id, { ok: true }), true);
  assert.deepEqual(await promise, { ok: true });
  const second = broker.invoke(student, "get_diagnostics", {}, () => permitted);
  broker.cancel(student);
  await assert.rejects(second, /disconnected/);
  const third = broker.invoke(student, "get_diagnostics", {}, () => permitted);
  permitted = false;
  assert.equal(broker.next(student), null);
  await assert.rejects(third, /Session changed/);
});
test(
  "HTTP dashboard -> agent -> student heartbeat -> result -> model loop",
  { timeout: 15000 },
  async (t) => {
    let count = 0;
    const agent = createErrorAnalyzer({
      modelPreflight: async ({ analysisModel, verificationModel }) => ({
        analysis: [analysisModel],
        verification: [verificationModel],
      }),
      ...opts,
      fetchImpl: async (_url, options) => {
        count++;
        if (!JSON.parse(options.body).tools) return verificationReply();
        return count === 1
          ? reply({ tool_calls: [call("get_diagnostics", {})] })
          : reply({ content: JSON.stringify(final) });
      },
    });
    const server = createLectureServer({ errorAnalyzer: agent });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeEventStreams();
      server.closeAllConnections();
      server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}/api`,
      clientId = randomUUID(),
      seatId = "seat-1";
    let runId;
    const student = async (action, extra = {}, identity = clientId) => {
      const response = await fetch(`${base}/student/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: randomUUID(),
          clientId: identity,
          runId,
          body: { seatId, clientId: identity, ...extra },
        }),
      });
      return { status: response.status, data: await response.json() };
    };
    const connection = await student("connect");
    assert.equal(connection.status, 200);
    runId = connection.data.runId;
    const snapshotId = randomUUID();
    const snapshot = {
      dashboardVersion: 1,
      id: snapshotId,
      capturedAt: new Date().toISOString(),
      trigger: "diagnostic_error",
      sources: [],
      diagnostics: [
        {
          file: "main.py",
          severity: "errors",
          message: "Captured NameError",
          line: 1,
        },
      ],
    };
    const sync = await student("work:sync", {
      workSnapshots: [snapshot],
      aiAnalysisAllowed: true,
      telemetry: {
        summaryOnly: true,
        schemaVersion: 1,
        capturedAt: new Date().toISOString(),
        diagnostics: { counts: { errors: 1 } },
      },
    });
    assert.equal(sync.status, 200);
    assert.ok(sync.data.acknowledgedSnapshotIds.includes(snapshotId));
    assert.equal((await student("heartbeat")).data.agentTool, null);
    assert.equal(count, 0);
    const analysis = fetch(`${base}/dashboard/error-analysis`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seatId, snapshotId }),
    });
    let job;
    for (let i = 0; i < 100; i++) {
      const next = (await student("heartbeat")).data.agentTool;
      if (!next) {
        await delay(30);
        continue;
      }
      if (next.name === "find_workspace_files") {
        await student("agent:result", {
          toolId: next.id,
          result: { ok: true, data: { files: ["main.py"], nextOffset: null } },
        });
        continue;
      }
      if (next.name === "read_source_file") {
        await student("agent:result", {
          toolId: next.id,
          result: { ok: true, data: { file: "main.py", content: "print(missing)" } },
        });
        continue;
      }
      job = next;
      break;
    }
    assert.equal(job?.name, "get_diagnostics");
    assert.notEqual(
      (
        await student(
          "agent:result",
          { toolId: job.id, result: { ok: true } },
          randomUUID(),
        )
      ).status,
      200,
    );
    assert.equal(
      (
        await student("agent:result", {
          toolId: job.id,
          result: {
            ok: true,
            data: {
              items: [
                {
                  file: "main.py",
                  severity: "errors",
                  message: "Captured NameError",
                  line: 1,
                },
              ],
            },
          },
        })
      ).status,
      200,
    );
    const response = await analysis;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).estimatedCause, final.estimatedCause);
    assert.equal(count, 3);
  },
);

test("Haiku 5.5 accepts auto and none without weakening data protection", async () => {
  const requests = [];
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    maxAnalysisRounds: 7,
    model: "anthropic/claude-haiku-5.5",
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (!body.tools) return verificationReply();
      // 실제 공개 endpoint의 tool_choice 지원 범위를 재현한다.
      if (!["auto", "none"].includes(body.tool_choice))
        return new Response(
          JSON.stringify({
            error: { message: "No endpoints found that support tool choice" },
          }),
          { status: 404 },
        );
      if (requests.length < 7)
        return reply({
          tool_calls: [call("get_diagnostics", {}, `call-${requests.length}`)],
        });
      return reply({ content: JSON.stringify(final) });
    },
  });
  const result = await agent.analyze(
    { id: "snapshot" },
    { invokeTool: async () => ({ ok: true, data: diagnosticData() }) },
  );
  assert.equal(result.estimatedCause, final.estimatedCause);
  assert.deepEqual(
    requests.map((request) => request.tool_choice),
    ["auto", "auto", "auto", "auto", "auto", "auto", "none", undefined],
  );
  for (const request of requests)
    assert.deepEqual(request.provider, {
      data_collection: "deny",
      zdr: true,
      require_parameters: true,
    });
});

test("auto retries a missing initial tool call once, then requires evidence", async () => {
  const requests = [];
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      if (!requests.at(-1).tools) return verificationReply();
      return requests.length === 2
        ? reply({ tool_calls: [call("get_diagnostics", {})] })
        : reply({ content: JSON.stringify(final) });
    },
  });
  const result = await agent.analyze(
    { id: "snapshot" },
    { invokeTool: async () => ({ ok: true, data: diagnosticData() }) },
  );
  assert.equal(requests.length, 4);
  assert.equal(result.estimatedCause, final.estimatedCause);
  assert.match(requests[1].messages.at(-1).content, /도구를 호출/);
  let attempts = 0;
  const noEvidence = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    fetchImpl: async () => {
      attempts++;
      return reply({ content: JSON.stringify(final) });
    },
  });
  assert.equal(
    (
      await noEvidence.analyze(
        { id: "snapshot" },
        { invokeTool: () => assert.fail("unexpected invocation") },
      )
    ).estimatedCause,
    null,
  );
  assert.equal(attempts, 2);
});

test("HTTP 404 classifies routing errors without exposing external response text", async () => {
  for (const [upstreamMessage, expectedDetail] of [
    [
      "No endpoints found matching your data policy (Zero data retention). PRIVATE_STUDENT_DATA",
      /데이터 보호 조건/,
    ],
    [
      "No endpoints found that support tool use. PRIVATE_STUDENT_DATA",
      /도구 호출 옵션/,
    ],
    ["not a valid model ID. PRIVATE_STUDENT_DATA", /OPENROUTER_MODEL/],
    ["PRIVATE_STUDENT_DATA", /사용 가능한 제공업체/],
  ]) {
    const responses = [];
    const agent = createErrorAnalyzer({
      modelPreflight: async ({ analysisModel, verificationModel }) => ({
        analysis: [analysisModel],
        verification: [verificationModel],
      }),
      ...opts,
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: upstreamMessage } }), {
          status: 404,
        }),
    });
    await assert.rejects(
      agent.analyze(
        { id: "snapshot" },
        {
          invokeTool: () => assert.fail("unexpected invocation"),
          journal: {
            request: async () => {},
            response: async (entry) => responses.push(entry),
          },
        },
      ),
      (error) => {
        assert.equal(error.code, "http_404");
        assert.match(error.publicMessage, expectedDetail);
        assert.doesNotMatch(error.publicMessage, /PRIVATE_STUDENT_DATA/);
        return true;
      },
    );
    assert.equal(responses[0].httpStatus, 404);
    assert.doesNotMatch(JSON.stringify(responses), /PRIVATE_STUDENT_DATA/);
  }
});

test("GPT-6 Luna requires initial evidence, uses low reasoning, and preserves tool history", async () => {
  const requests = [];
  const reasoningDetails = [
    {
      type: "reasoning.encrypted",
      data: "mock-opaque-reasoning",
      id: "rs_1",
      format: "openai-responses-v1",
      index: 0,
    },
  ];
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    maxAnalysisRounds: 7,
    model: "openai/gpt-6-luna",
    fetchImpl: async (_url, options) => {
      const request = JSON.parse(options.body);
      requests.push(request);
      if (!request.tools) return verificationReply();
      if (requests.length < 7) {
        return reply({
          tool_calls: [call("get_diagnostics", {}, `call-${requests.length}`)],
          reasoning_details: reasoningDetails,
        });
      }
      return Response.json({
        model: "openai/gpt-6-luna",
        choices: [
          {
            message: { content: JSON.stringify(final) },
            finish_reason: "stop",
          },
        ],
      });
    },
  });
  const result = await analyzer.analyze(
    { id: "snapshot" },
    { invokeTool: async () => ({ ok: true, data: diagnosticData() }) },
  );
  assert.equal(result.estimatedCause, final.estimatedCause);
  assert.deepEqual(
    requests.map((request) => request.tool_choice),
    ["required", "auto", "auto", "auto", "auto", "auto", "none", undefined],
  );
  for (const request of requests) {
    if (request.tools) {
      assert.equal(request.model, "openai/gpt-6-luna");
      assert.deepEqual(request.reasoning, { effort: "low" });
    }
    assert.deepEqual(request.provider, {
      data_collection: "deny",
      zdr: true,
      require_parameters: true,
    });
  }
  // 추론 메타데이터는 제외하고 도구 호출 ID는 유지한다.
  assert.equal(requests[1].messages.at(-2).reasoning_details, undefined);
  assert.equal(requests[1].messages.at(-1).tool_call_id, "call-1");
});

test("GPT-6 Luna never returns a cause without successful tool evidence", async () => {
  const requests = [];
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    maxAnalysisRounds: 7,
    model: "openai/gpt-6-luna",
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return reply({ content: JSON.stringify(final) });
    },
  });
  const result = await analyzer.analyze(
    { id: "snapshot" },
    { invokeTool: () => assert.fail("unexpected tool call") },
  );
  assert.equal(result.estimatedCause, null);
  assert.deepEqual(
    requests.map((request) => request.tool_choice),
    ["required", "auto"],
  );
});

test("broker deadlines and lost acknowledgement retries distinguish accepted and expired jobs", async () => {
  let now = 1000;
  const broker = createAgentToolBroker({ now: () => now }),
    student = {};
  const first = broker.invoke(student, "get_diagnostics", {}, () => true, {
    remainingMs: 1000,
  });
  const job = broker.next(student);
  assert.equal(job.remainingMs, 1000);
  now += 1001;
  const rejected = assert.rejects(first, /timed out/);
  assert.equal(broker.submit(student, job.id, { ok: true }), false);
  await rejected;
  const second = broker.invoke(student, "get_diagnostics", {}, () => true);
  const next = broker.next(student);
  assert.equal(broker.submit(student, next.id, { ok: true }), true);
  assert.equal(broker.submit(student, next.id, { ok: true }), true);
  assert.deepEqual(await second, { ok: true });
  const controller = new AbortController();
  const third = broker.invoke(student, "get_diagnostics", {}, () => true, {
    signal: controller.signal,
  });
  const cancellation = assert.rejects(third, /cancelled/);
  controller.abort();
  await cancellation;
  assert.equal(broker.next(student), null);
});

test("OpenRouter transient retry respects Retry-After and journals each physical attempt", async () => {
  const requests = [],
    responses = [],
    waits = [];
  let calls = 0;
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    retrySleep: async (ms) => {
      waits.push(ms);
    },
    fetchImpl: async (_url, options) => {
      calls++;
      if (!JSON.parse(options.body).tools) return verificationReply();
      if (calls === 1)
        return new Response("{}", {
          status: 429,
          headers: { "Retry-After": "2" },
        });
      if (calls === 2)
        return reply({ tool_calls: [call("get_diagnostics", {})] });
      return reply({ content: JSON.stringify(final) });
    },
  });
  const result = await analyzer.analyze(
    { id: "snapshot" },
    {
      invokeTool: async () => ({ ok: true, data: diagnosticData() }),
      journal: {
        request: async (entry) => requests.push(entry),
        response: async (entry) => responses.push(entry),
      },
    },
  );
  assert.equal(result.estimatedCause, final.estimatedCause);
  assert.deepEqual(waits, [2000]);
  assert.deepEqual(
    requests.map((entry) => entry.attempt),
    [1, 2, 1, 1],
  );
  assert.equal(new Set(requests.map((entry) => entry.analysisId)).size, 4);
  assert.equal(responses[0].httpStatus, 429);
});

test("abort during OpenRouter request prevents retries and tool dispatch", async () => {
  const controller = new AbortController();
  let calls = 0;
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    fetchImpl: async (_url, { signal }) => {
      calls++;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
        controller.abort();
      });
    },
  });
  await assert.rejects(
    analyzer.analyze(
      { id: "snapshot" },
      {
        signal: controller.signal,
        invokeTool: () => assert.fail("cancelled tool"),
      },
    ),
    { code: "analysis_cancelled" },
  );
  assert.equal(calls, 1);
});

test(
  "HTTP disconnect cancels pending tool and releases analysis slot",
  { timeout: 15000 },
  async (t) => {
    const agent = createErrorAnalyzer({
      modelPreflight: async ({ analysisModel, verificationModel }) => ({
        analysis: [analysisModel],
        verification: [verificationModel],
      }),
      ...opts,
      fetchImpl: async () =>
        reply({ tool_calls: [call("get_diagnostics", {})] }),
    });
    const server = createLectureServer({ errorAnalyzer: agent });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeEventStreams();
      server.closeAllConnections();
      server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}/api`,
      clientId = randomUUID(),
      seatId = "seat-1";
    let runId;
    async function student(action, extra = {}) {
      const res = await fetch(`${base}/student/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: randomUUID(),
          clientId,
          runId,
          body: { seatId, clientId, ...extra },
        }),
      });
      return res.json();
    }
    runId = (await student("connect")).runId;
    const snapshotId = randomUUID();
    await student("work:sync", {
      workSnapshots: [
        {
          dashboardVersion: 1,
          id: snapshotId,
          capturedAt: new Date().toISOString(),
          trigger: "diagnostic_error",
        },
      ],
      aiAnalysisAllowed: true,
      telemetry: {
        summaryOnly: true,
        schemaVersion: 1,
        capturedAt: new Date().toISOString(),
        diagnostics: { counts: { errors: 1 } },
      },
    });
    const controller = new AbortController();
    const analyze = () =>
      fetch(`${base}/dashboard/error-analysis`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ seatId, snapshotId }),
        signal: controller.signal,
      });
    const pending = analyze();
    let job;
    for (let i = 0; i < 100 && !job; i++) {
      job = (await student("heartbeat")).agentTool;
      if (!job) await delay(30);
    }
    assert.ok(job);
    const cancelled = assert.rejects(pending);
    controller.abort();
    await cancelled;
    for (let i = 0; i < 100; i++) {
      if (!(await student("heartbeat")).agentTool) break;
      await delay(20);
    }
    assert.equal((await student("heartbeat")).agentTool, null);
    assert.equal(
      (await student("agent:result", { toolId: job.id, result: { ok: true } }))
        .accepted,
      false,
    );
    const secondController = new AbortController();
    const nextAnalysis = fetch(`${base}/dashboard/error-analysis`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ seatId, snapshotId }),
      signal: secondController.signal,
    });
    let next;
    for (let i = 0; i < 100 && !next; i++) {
      next = (await student("heartbeat")).agentTool;
      if (!next) await delay(30);
    }
    const secondCancelled = assert.rejects(nextAnalysis);
    secondController.abort();
    await secondCancelled;
    assert.ok(next);
    assert.notEqual(next.id, job.id);
  },
);

test("the twelfth Tool call triggers final-only analysis without losing evidence", async () => {
  const requests = [];
  let toolInvocations = 0;
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    maxToolCalls: 12,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (!body.tools) return verificationReply();
      if (body.tool_choice === "none")
        return reply({ content: JSON.stringify(final) });
      return reply({
        tool_calls: Array.from({ length: 4 }, (_, index) =>
          call("get_diagnostics", {}, `batch-${requests.length}-${index}`),
        ),
      });
    },
  });
  const result = await agent.analyze(
    { id: "snapshot" },
    {
      invokeTool: async () => {
        toolInvocations++;
        return { ok: true, data: diagnosticData() };
      },
    },
  );
  assert.equal(toolInvocations, 12);
  assert.deepEqual(
    requests.map((request) => request.tool_choice),
    ["auto", "auto", "auto", "none", undefined],
  );
  assert.equal(result.estimatedCause, final.estimatedCause);
  assert.equal(
    requests.at(-2).messages.filter((message) => message.role === "tool")
      .length,
    12,
  );
});

test("an excessive Tool batch transitions to final-only analysis with the previous evidence", async () => {
  const requests = [];
  let toolInvocations = 0;
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (!body.tools) return verificationReply();
      if (requests.length === 1)
        return reply({ tool_calls: [call("get_diagnostics", {})] });
      if (requests.length === 2)
        return reply({
          tool_calls: Array.from({ length: 5 }, (_, index) =>
            call("get_diagnostics", {}, `excessive-${index}`),
          ),
        });
      assert.equal(body.tool_choice, "none");
      return reply({ content: JSON.stringify(final) });
    },
  });
  const result = await agent.analyze(
    { id: "snapshot" },
    {
      invokeTool: async () => {
        toolInvocations++;
        return { ok: true, data: diagnosticData() };
      },
    },
  );
  assert.equal(toolInvocations, 1);
  assert.equal(result.estimatedCause, final.estimatedCause);
  assert.equal(
    requests.at(-2).messages.filter((message) => message.role === "tool")
      .length,
    1,
  );
  assert.ok(!JSON.stringify(requests.at(-2)).includes("excessive-"));
});

test("final-only requests still require exact token approval and resume without repeating Tools", async () => {
  const requests = [];
  let toolInvocations = 0;
  const budget = createAnalysisBudget({
    countTokens: async (messages) => ({
      inputTokens: messages.some((message) =>
        message.content.includes("추가 도구 호출이 불가능합니다"),
      )
        ? 120
        : 50,
      countingMethod: "test",
    }),
    lookupPricing: async () => null,
  });
  const agent = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    ...opts,
    maxToolCalls: 12,
    budget,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body);
      if (!body.tools) return verificationReply();
      if (body.tool_choice === "none")
        return reply({ content: JSON.stringify(final) });
      return reply({
        tool_calls: Array.from({ length: 4 }, (_, index) =>
          call("get_diagnostics", {}, `call-${requests.length}-${index}`),
        ),
      });
    },
  });
  const snapshot = { id: "snapshot" };
  const scope = {
    getMaxInputTokens: () => 100,
    invokeTool: async () => {
      toolInvocations++;
      return { ok: true, data: diagnosticData() };
    },
  };
  const paused = await agent.analyze(snapshot, scope);
  assert.equal(paused.budgetWarning.round, 4);
  assert.equal(requests.length, 3);
  assert.equal(toolInvocations, 12);
  const result = await agent.analyze(snapshot, {
    ...scope,
    confirmationToken: paused.budgetWarning.confirmationToken,
  });
  assert.equal(toolInvocations, 12);
  assert.equal(requests.length, 5);
  assert.equal(requests.at(-2).tool_choice, "none");
  assert.equal(
    requests
      .at(-2)
      .messages.filter(
        (message) =>
          message.role === "user" &&
          message.content.includes("추가 도구 호출이 불가능합니다"),
      ).length,
    1,
  );
  assert.equal(result.estimatedCause, final.estimatedCause);
  assert.equal(result.cumulativeEstimatedInputTokens, 320);
});
