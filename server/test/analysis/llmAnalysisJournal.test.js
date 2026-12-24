import { makeClient } from "../../test-support/httpClient.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLectureServer, fetch } from "../../test-support/studentAuth.js";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";
import { createLlmAnalysisJournal } from "../../test-support/llmAnalysisJournal.js";
import { loadConfig } from "../../src/config.js";

const snapshot = () => ({
  dashboardVersion: 1,
  id: randomUUID(),
  capturedAt: new Date().toISOString(),
  trigger: "terminal_error",
  execution: { exitCode: 1 },
});
const readRecords = (directory, name) =>
  readFileSync(join(directory, name), "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
function temporaryRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "lct-llm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("CLI configuration does not enable unused raw analysis journals", () => {
  const config = loadConfig({
    STUDENT_ACCESS_CODE: "test",
    LLM_ANALYSIS_ROOT: "custom",
  });
  assert.equal(Object.hasOwn(config, "llmAnalysisRoot"), false);
});

test("HTTP analysis caches the result and retains only business logs, not raw AI requests", async (t) => {
  const root = temporaryRoot(t);
  const apiKey = "test-secret-credential";
  const requests = [];
  let calls = 0;
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey,
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async (_url, options) => {
      calls++;
      requests.push(options.body);
      return new Response(
        JSON.stringify({
          model: "test/model",
          verificationModel: "openai/gpt-5.4",
          choices: [
            {
              message: {
                content: JSON.stringify({
                  estimatedCause: "analysis result",
                  solution: "evidence",
                  additionalData: [],
                }),
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      );
    },
  });
  const server = createLectureServer({
    errorAnalyzer: analyzer,
    activityLogFile: join(root, "activity.jsonl"),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const { post } = makeClient(t, `http://127.0.0.1:${server.address().port}`);
  const student = { seatId: "seat-1", clientId: randomUUID() };
  const raw = snapshot();
  raw.analysis = {
    schemaVersion: 2,
    capturedAt: raw.capturedAt,
    environment: {},
    workspace: { trusted: true, openDocumentCount: 0, insertSpaces: false },
    diagnostics: { counts: { errors: 0 } },
    execution: {
      shellIntegrationCount: 0,
      events: [{ kind: "terminal_ended", at: raw.capturedAt, exitCode: 0 }],
    },
    extensions: { items: [{ id: "example.python", active: false }] },
    analysisContext: {
      manifestPatternStatus: {
        "requirements*.txt": { status: "absent", matchedFiles: [] },
      },
    },
  };
  raw.tabs = ["main.py"];
  raw.sources = [{ file: "main.py", content: "print(1)", startLine: 1 }];
  raw.projectSources = [{ file: "main.py", content: "print(2)", startLine: 1 }];
  assert.equal((await post("student/connect", student)).status, 200);
  await post("student/work:sync", {
    ...student,
    aiAnalysisAllowed: true,
    workSnapshots: [raw],
    telemetry: {
      summaryOnly: true,
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      diagnostics: { counts: { errors: 0 } },
      runtimeError: true,
    },
  });
  const request = { seatId: student.seatId, snapshotId: raw.id };
  const result = await post("dashboard/error-analysis", request);
  assert.equal(result.status, 200);
  assert.equal((await post("dashboard/error-analysis", request)).status, 200);
  assert.equal(calls, 2);
  const logs = await (
    await fetch(`http://127.0.0.1:${server.address().port}/api/dashboard/logs`)
  ).json();
  const analyses = logs.filter((entry) => entry.type === "error_analysis");
  assert.equal(analyses.length, 1);
  assert.equal(analyses[0].analysis.snapshotId, raw.id);
  assert.equal(result.body.estimatedCause, null);
  assert.ok(!JSON.stringify(logs).includes(apiKey));
  assert.ok(!JSON.stringify(logs).includes("requestBody"));
  assert.ok(!JSON.stringify(requests).includes("print(1)"));
  assert.ok(!JSON.stringify(requests).includes("print(2)"));
});

test("failed requests persist paired errors without raw error bodies", async (t) => {
  const root = temporaryRoot(t);
  const journal = createLlmAnalysisJournal(root, { id: "test-run" });
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "key",
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    retrySleep: async () => {},
    fetchImpl: async () =>
      new Response("private-provider-data", { status: 429 }),
  });
  await assert.rejects(
    analyzer.analyze(snapshot(), {
      journal,
      runId: "test-run",
      invokeTool: async () => ({ ok: true }),
    }),
    { code: "http_429" },
  );
  const directory = join(root, "test-run");
  const requests = readRecords(directory, "requests.jsonl");
  const responses = readRecords(directory, "responses.jsonl");
  assert.equal(requests[0].analysisId, responses[0].analysisId);
  assert.equal(responses[0].status, "failed");
  assert.equal(responses[0].httpStatus, 429);
  assert.equal(responses[0].error.code, "http_429");
  assert.ok(!JSON.stringify(responses).includes("private-provider-data"));
});

test("request journal failure prevents any external request", async () => {
  let called = false;
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "key",
    model: "test/model",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: async () => {
      called = true;
    },
  });
  await assert.rejects(
    analyzer.analyze(snapshot(), {
      invokeTool: async () => ({ ok: true }),
      journal: {
        request() {
          throw new Error("disk full");
        },
      },
    }),
    { code: "analysis_log_write_failed" },
  );
  assert.equal(called, false);
});
