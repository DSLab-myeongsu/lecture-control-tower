import { test } from "node:test";
import assert from "node:assert/strict";
import {
  safeText,
  sanitizeToolResult,
} from "../../src/services/analysisEvidence.js";
import { createAgentToolBroker } from "../../src/services/agentToolBroker.js";

test("credential masking preserves ordinary source identifiers and expressions", () => {
  assert.equal(
    safeText("token = tokenizer.encode(text)"),
    "token = tokenizer.encode(text)",
  );
  assert.equal(
    safeText('password = "private-value"; print(missing)'),
    "password = [REDACTED]; print(missing)",
  );
  assert.deepEqual(
    sanitizeToolResult({ tokenCount: 12, password: "private-value" }),
    { tokenCount: 12 },
  );
  assert.doesNotMatch(safeText("API_TOKEN=private-value"), /private-value/);
});

test("parallel read jobs have independent IDs and acknowledgments", async () => {
  const broker = createAgentToolBroker();
  const student = {};
  const first = broker.invoke(student, "get_active_document", {}, () => true);
  const second = broker.invoke(student, "get_workspace_info", {}, () => true);
  const jobs = broker.nextBatch(student);
  assert.equal(jobs.length, 2);
  assert.equal(broker.submit(student, jobs[1].id, { ok: true, data: 2 }), true);
  assert.equal(broker.submit(student, jobs[0].id, { ok: true, data: 1 }), true);
  assert.deepEqual(await Promise.all([first, second]), [
    { ok: true, data: 1 },
    { ok: true, data: 2 },
  ]);
  assert.equal(broker.submit(student, jobs[1].id, {}), true);
  assert.equal(broker.nextBatch(student).length, 0);
});

import {
  distinctModelFamilies,
  observationFingerprints,
  createErrorAnalyzer,
} from "../../src/services/errorAnalysis.js";
import { buildVerificationSupplement } from "../../src/services/analysisEvidence.js";

test("new model providers are supported without treating unknown same-provider models as distinct", () => {
  assert.equal(
    distinctModelFamilies("new-provider/model-v1", "openai/gpt-5.4"),
    true,
  );
  assert.equal(
    distinctModelFamilies("openai/new-model", "openai/gpt-5.4"),
    false,
  );
  assert.equal(
    distinctModelFamilies("openai/gpt-5.4", "openai/gpt-5-mini"),
    false,
  );
});

test("invalid model pair stops before external requests", async () => {
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-5.4",
    verificationModel: "openai/gpt-5-mini",
    fetchImpl: () => assert.fail("unexpected request"),
  });
  const result = await analyzer.analyze(
    {},
    { invokeTool: () => assert.fail("unexpected tool") },
  );
  assert.equal(result.verificationFailureReason, "model_identity_unconfirmed");
});

test("repeated observations do not count as new evidence", () => {
  const observation = (text, observedAt) => ({
    source: "get_diagnostics",
    entries: [{ text, observedAt }],
  });
  const first = { T1: observation("NameError", "first") };
  assert.deepEqual(
    observationFingerprints(first),
    observationFingerprints({
      ...first,
      T2: observation("NameError", "later"),
    }),
  );
  assert.equal(
    observationFingerprints({ ...first, T2: observation("TypeError", "later") })
      .length,
    2,
  );
});

test("supplement distinguishes ancillary truncation from critical truncation", () => {
  const text = "ordinary information ".repeat(3000);
  const ancillary = buildVerificationSupplement({
    T1: {
      source: "workspace",
      entries: [{ kind: "source", text, anchor: false }],
    },
  });
  assert.equal(ancillary.contextLimited, true);
  assert.equal(ancillary.observations[0].criticalItemsLimited, 0);
  const critical = buildVerificationSupplement({
    T1: {
      source: "terminal",
      entries: [{ kind: "terminal", text, anchor: true }],
    },
  });
  assert.ok(critical.observations[0].criticalItemsLimited > 0);
});

test("unquoted passwords in logs are masked without losing adjacent error output", () => {
  assert.equal(
    safeText("password=private-value\nNameError: missing"),
    "password=[REDACTED]\nNameError: missing",
  );
});
