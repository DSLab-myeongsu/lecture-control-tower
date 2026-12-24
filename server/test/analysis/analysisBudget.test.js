import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLectureServer, fetch } from "../../test-support/studentAuth.js";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";
import {
  createAnalysisBudget,
  countInputTokens,
  estimateCost,
  createPricingLookup,
  MAX_OUTPUT_TOKENS,
} from "../../src/services/analysisBudget.js";
import {
  createAnalysisSettings,
  DEFAULT_MAX_INPUT_TOKENS,
} from "../../src/repositories/analysisSettings.js";
import { makeClient } from "../../test-support/httpClient.js";

const summary = {
  estimatedCause: "오류",
  solution: "근거",
  additionalData: [],
};
const pricing = {
  prompt: "0.000002",
  completion: "0.000010",
  request: "0.001",
};

test("settings survive restart; invalid limits never overwrite persisted settings", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-budget-settings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "settings.json");
  const store = createAnalysisSettings(path);
  assert.equal(store.get().maxInputTokens, DEFAULT_MAX_INPUT_TOKENS);
  store.set(12000, 50000);
  for (const invalid of [0, -1, 1.5, "100", null, Infinity])
    assert.throws(() => store.set(invalid));
  assert.equal(createAnalysisSettings(path).get().maxInputTokens, 12000);
  assert.equal(createAnalysisSettings(path).get().maxTotalInputTokens, 50000);
});

test("token worker counts both messages, including Korean, code and special token strings", async () => {
  const system = { role: "system", content: "시스템 프롬프트" };
  const user = { role: "user", content: "학생 코드 <|endoftext|>\nprint(42)" };
  const single = await countInputTokens([user], "openai/gpt-4o");
  const both = await countInputTokens([system, user], "openai/gpt-4o");
  assert.ok(both.inputTokens > single.inputTokens);
  assert.ok(
    [
      "model_tokenizer_estimate",
      "reference_tokenizer_estimate",
      "utf8_byte_estimate",
    ].includes(both.countingMethod),
  );
});

test("price lookup uses public catalog, caches it, and reports unknown prices rather than zero", async () => {
  let calls = 0;
  const lookup = createPricingLookup(async (url, init) => {
    calls++;
    assert.equal(url, "https://openrouter.ai/api/v1/models");
    assert.equal(init.body, undefined);
    assert.equal(init.headers, undefined);
    return Response.json({ data: [{ id: "test/model", pricing }] });
  });
  assert.deepEqual(await lookup("test/model"), pricing);
  assert.equal(await lookup("unknown"), null);
  assert.equal(calls, 1);
  assert.ok(
    Math.abs(
      estimateCost(20000, pricing).estimatedCostUsd -
        (0.041 + MAX_OUTPUT_TOKENS * Number(pricing.completion)),
    ) < 1e-12,
  );
  assert.equal(estimateCost(20000, null).estimatedCostUsd, null);
  assert.equal(
    estimateCost(20000, { prompt: "-1", completion: "0" }).inputCostUsd,
    null,
  );
  assert.equal(
    estimateCost(20000, { prompt: "0", completion: "0" }).estimatedCostUsd,
    0,
  );
});

test("approval is required only above limit and bound to exact request, scope and current limit", async () => {
  const budget = createAnalysisBudget({
    countTokens: async () => ({ inputTokens: 200, countingMethod: "test" }),
    lookupPricing: async () => pricing,
  });
  let limit = 200;
  const input = {
    requestBody: "full payload",
    messages: [],
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    getMaxInputTokens: () => limit,
    scope: { sessionId: "first", snapshotId: "snap" },
  };
  assert.equal(await budget(input), null);
  limit = 199;
  const warning = await budget(input);
  assert.equal(warning.inputTokens, 200);
  assert.equal(warning.maxInputTokens, 199);
  assert.equal(
    await budget({ ...input, confirmationToken: warning.confirmationToken }),
    null,
  );
  for (const altered of [
    { requestBody: "other" },
    { scope: { sessionId: "other", snapshotId: "snap" } },
    { confirmationToken: "true" },
  ]) {
    assert.equal(
      (
        await budget({
          ...input,
          confirmationToken: warning.confirmationToken,
          ...altered,
        })
      ).code,
      "AI_INPUT_TOKEN_LIMIT_EXCEEDED",
    );
  }
  limit = 100;
  assert.equal(
    (await budget({ ...input, confirmationToken: warning.confirmationToken }))
      .maxInputTokens,
    100,
  );
});

test("HTTP: request and follow-up approvals send exact pending input without replay; cancellation leaves snapshot intact", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-budget-http-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let countedMessages;
  let calls = 0;
  let sentBody;
  const requests = [];
  const budget = createAnalysisBudget({
    countTokens: async (messages) => {
      countedMessages = structuredClone(messages);
      return { inputTokens: 20000, countingMethod: "test" };
    },
    lookupPricing: async () => pricing,
  });
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    budget,
    fetchImpl: async (_url, options) => {
      calls++;
      sentBody = options.body;
      requests.push(sentBody);
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: { content: JSON.stringify(summary) },
          },
        ],
      });
    },
  });
  const server = createLectureServer({
    errorAnalyzer: analyzer,
    analysisSettingsFile: join(root, "settings.json"),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const { post } = makeClient(t, base);
  const student = { seatId: "seat-1", clientId: randomUUID() };
  const snapshot = {
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    trigger: "diagnostic_error",
    triggerFile: "main.py",
    sources: [
      {
        file: "main.py",
        content: "print(unknown)\n" + "a".repeat(10000) + "\nEND_MARKER",
        startLine: 1,
      },
    ],
  };
  await post("student/connect", student);
  let stopToolPump = false;
  t.after(() => {
    stopToolPump = true;
  });
  void (async () => {
    while (!stopToolPump) {
      const hb = await post("student/heartbeat", student).catch(() => null);
      const tool = hb?.body?.agentTool;
      if (tool) {
        await post("student/agent:result", {
          ...student,
          toolId: tool.id,
          result: { ok: true, data: { files: ["main.py"], nextOffset: null } },
        }).catch(() => {});
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  })();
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
    (await post("dashboard/analysis-settings", { maxInputTokens: 10000 }))
      .status,
    200,
  );
  assert.equal(
    (await post("dashboard/analysis-settings", { maxInputTokens: -1 })).status,
    400,
  );
  assert.equal(
    (
      await post(
        "dashboard/analysis-settings",
        { maxInputTokens: 1 },
        { Origin: "https://external.example" },
      )
    ).status,
    403,
  );
  assert.equal(
    (await (await fetch(`${base}/api/dashboard/analysis-settings`)).json())
      .maxInputTokens,
    10000,
  );
  const path = `dashboard/work-snapshots?seatId=${student.seatId}&view=list`;
  const before = await (await fetch(`${base}/api/${path}`)).json();
  const request = { seatId: student.seatId, snapshotId: snapshot.id };
  const first = await post("dashboard/error-analysis", request);
  assert.equal(first.status, 409);
  assert.equal(first.body.inputTokens, 20000);
  assert.equal(first.body.maxInputTokens, 10000);
  assert.equal(first.body.estimatedOutputTokens, MAX_OUTPUT_TOKENS);
  assert.ok(
    Math.abs(
      first.body.estimatedCostUsd -
        (0.041 + MAX_OUTPUT_TOKENS * Number(pricing.completion)),
    ) < 1e-12,
  );
  assert.equal(calls, 0);
  assert.deepEqual(await (await fetch(`${base}/api/${path}`)).json(), before);

  assert.equal(
    (
      await post("dashboard/error-analysis", {
        ...request,
        confirmationToken: true,
      })
    ).status,
    409,
  );
  assert.equal(calls, 0);
  const expectedMessages = structuredClone(countedMessages);
  const approved = await post("dashboard/error-analysis", {
    ...request,
    confirmationToken: first.body.confirmationToken,
  });
  assert.equal(approved.status, 409);
  assert.equal(approved.body.round, 2);
  assert.equal(approved.body.cumulativeInputTokens, 20000);
  assert.equal(calls, 1);
  const completed = await post("dashboard/error-analysis", {
    ...request,
    confirmationToken: approved.body.confirmationToken,
  });
  assert.equal(completed.status, 200);
  assert.equal(calls, 2);
  assert.ok(
    requests.every(
      (body) => JSON.parse(body).max_completion_tokens === MAX_OUTPUT_TOKENS,
    ),
  );
  assert.deepEqual(
    JSON.parse(requests[0]).messages.map((message) => ({
      role: message.role,
      content: JSON.stringify(message),
    })),
    expectedMessages.slice(0, 2),
  );
  assert.ok(!requests[0].includes("END_MARKER"));
  assert.equal(completed.body.cumulativeEstimatedInputTokens, 40000);
  assert.equal((await post("dashboard/error-analysis", request)).status, 200);
  assert.equal(calls, 2);
});

test("HTTP uses the exact unresolved error-event snapshot rather than the later save or prior unrelated history", async (t) => {
  const requests = [];
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    budget: async () => null,
    countTokens: async () => ({ inputTokens: 100 }),
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                estimatedCause: null,
                solution: "조회 근거 부족",
                additionalData: ["진단 정보"],
              }),
            },
          },
        ],
      });
    },
  });
  const server = createLectureServer({ errorAnalyzer: analyzer });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const { post } = makeClient(t, `http://127.0.0.1:${server.address().port}`);
  const student = { seatId: "seat-1", clientId: randomUUID() };
  assert.equal((await post("student/connect", student)).status, 200);
  const now = Date.now();
  const snapshot = (offset, trigger, message) => ({
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date(now + offset).toISOString(),
    trigger,
    diagnostics: [{ file: "main.py", severity: "errors", line: 1, message }],
  });
  const oldError = snapshot(1, "diagnostic_error", "UNRELATED_OLDER_ERROR");
  const currentError = snapshot(2, "diagnostic_error", "EXACT_EVENT_ERROR");
  const laterSave = snapshot(3, "file_saved", "NEWER_SAVE_STATE");
  const sync = (item, evidenceAt) =>
    post("student/work:sync", {
      ...student,
      aiAnalysisAllowed: true,
      workSnapshots: [item],
      telemetry: {
        summaryOnly: true,
        schemaVersion: 1,
        capturedAt: item.capturedAt,
        diagnostics: { counts: { errors: 1 } },
        errorEvidenceAt: evidenceAt,
      },
    });
  await sync(oldError, oldError.capturedAt);
  await sync(currentError, currentError.capturedAt);
  await sync(laterSave, currentError.capturedAt);
  const result = await post("dashboard/error-analysis", {
    seatId: student.seatId,
    snapshotId: laterSave.id,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.snapshotId, laterSave.id);
  const firstRequest = JSON.stringify(requests[0]);
  assert.match(firstRequest, /later_snapshot/);
  assert.match(firstRequest, /NEWER_SAVE_STATE/);
  assert.doesNotMatch(firstRequest, /UNRELATED_OLDER_ERROR/);
});

test("HTTP retains the exact event through dashboard eviction and revocation invalidates archived consent", async (t) => {
  const loadedEvents = [];
  const analyzer = {
    configured: true,
    async analyze(_metadata, options) {
      loadedEvents.push(options.eventSnapshot);
      return {
        analysisId: randomUUID(),
        estimatedCause: null,
        solution: "test",
        additionalData: ["test"],
      };
    },
  };
  const server = createLectureServer({ errorAnalyzer: analyzer });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const { post } = makeClient(t, base);
  const student = { seatId: "seat-1", clientId: randomUUID() };
  assert.equal((await post("student/connect", student)).status, 200);
  const now = Date.now();
  const target = {
    id: randomUUID(),
    kind: "diagnostic_error",
    file: "main.py",
    diagnosticId: "a".repeat(64),
  };
  const snapshot = (offset, trigger, message) => ({
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date(now + offset).toISOString(),
    trigger,
    analysisTarget: target,
    hasError: true,
    diagnostics: [
      {
        file: "main.py",
        diagnosticId: target.diagnosticId,
        severity: "errors",
        line: 1,
        message,
      },
    ],
  });
  const event = snapshot(0, "diagnostic_error", "ORIGINAL_EVENT");
  const sync = (item, allowed = true) =>
    post("student/work:sync", {
      ...student,
      aiAnalysisAllowed: allowed,
      workSnapshots: [item],
      telemetry: {
        summaryOnly: true,
        schemaVersion: 1,
        capturedAt: item.capturedAt,
        diagnostics: { counts: { errors: 1 } },
        errorEvidenceAt: event.capturedAt,
        analysisTargetId: target.id,
      },
    });
  assert.equal((await sync(event)).status, 200);
  let latest;
  for (let offset = 1; offset <= 22; offset++) {
    latest = snapshot(offset, "file_saved", "LATER_SAVE");
    assert.equal((await sync(latest)).status, 200);
  }
  const list = await (
    await fetch(`${base}/api/dashboard/work-snapshots?seatId=seat-1&view=list`)
  ).json();
  assert.equal(list.items.length, 20);
  assert.ok(!list.items.some((item) => item.id === event.id));
  const diagnose = (item) =>
    post("dashboard/error-analysis", {
      seatId: student.seatId,
      snapshotId: item.id,
    });
  assert.equal((await diagnose(latest)).status, 200);
  assert.equal(loadedEvents[0].id, latest.id);
  assert.equal(loadedEvents[0].diagnostics[0].message, "LATER_SAVE");

  assert.equal(
    (await sync(snapshot(23, "file_saved", "REVOKED"), false)).status,
    200,
  );
  latest = snapshot(24, "file_saved", "NEW_CONSENT");
  assert.equal((await sync(latest)).status, 200);

  assert.equal((await sync(event)).status, 200);
  assert.equal((await diagnose(latest)).status, 200);
  assert.equal(loadedEvents[1].id, latest.id);
  assert.equal(loadedEvents[1].diagnostics[0].message, "NEW_CONSENT");
});
