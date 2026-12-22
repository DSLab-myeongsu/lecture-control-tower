import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sanitizeToolResult,
  buildVerificationSupplement,
} from "../../src/services/analysisEvidence.js";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";

test("camelCase credentials are removed from structured observations", () => {
  const result = sanitizeToolResult({
    accessToken: "example",
    refreshToken: "example",
    clientSecret: "example",
    databaseUrl: "example",
    status: "failed",
  });
  assert.deepEqual(result, { status: "failed" });
});
test("same-family explicit verifier is rejected before external requests", async () => {
  const analyzer = createErrorAnalyzer({
    modelPreflight: async ({ analysisModel, verificationModel }) => ({
      analysis: [analysisModel],
      verification: [verificationModel],
    }),
    apiKey: "test",
    model: "openai/gpt-5-mini",
    verificationModel: "openai/gpt-5.4",
    fetchImpl: () => assert.fail("external request"),
  });
  const result = await analyzer.analyze(
    {},
    { invokeTool: async () => ({ ok: true }) },
  );
  assert.equal(result.validationStatus, "verification_failed");
});
test("oversized observation metadata marks critical context limited", () => {
  const result = buildVerificationSupplement({
    E1: { source: "tool", entries: [], summary: { text: "x".repeat(210000) } },
  });
  assert.equal(result.criticalContextLimited, true);
});
