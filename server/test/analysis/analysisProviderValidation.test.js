import { test } from "node:test";
import assert from "node:assert/strict";
import { checkAnalysisModels } from "../../src/services/analysisModelPreflight.js";
import { createErrorAnalyzer } from "../../src/services/errorAnalysis.js";

const analysisModel = "openai/gpt-6-luna";
const verificationModel = "openai/gpt-5.4";
const catalog = [
  {
    id: analysisModel,
    canonical_slug: `${analysisModel}-2026-12-01`,
    supported_parameters: ["tools"],
  },
  { id: verificationModel },
];
const check = (endpoints) =>
  checkAnalysisModels({
    apiKey: "test",
    analysisModel,
    verificationModel,
    signal: new AbortController().signal,
    fetchImpl: async (url) =>
      Response.json({ data: url.endsWith("/models") ? catalog : endpoints }),
  });

test("provider catalog establishes exact canonical aliases", async () => {
  const result = await check([
    { model_id: analysisModel, supported_parameters: ["tools"] },
    { model_id: verificationModel },
  ]);
  assert.deepEqual(result.analysis, [analysisModel, catalog[0].canonical_slug]);
});
test("missing verifier ZDR route prevents analysis", async () => {
  await assert.rejects(
    check([{ model_id: analysisModel, supported_parameters: ["tools"] }]),
    /ZDR/,
  );
});
test("failed preflight prevents completion calls", async () => {
  const analyzer = createErrorAnalyzer({
    apiKey: "test",
    model: analysisModel,
    verificationModel,
    modelPreflight: async () => {
      throw new Error("unavailable");
    },
    fetchImpl: async () => assert.fail("completion called"),
  });
  const result = await analyzer.analyze(
    {},
    { invokeTool: async () => assert.fail("tool called") },
  );
  assert.equal(result.verificationFailureReason, "model_preflight_failed");
});

test("preflight retries transient failures and caches only successful model pairs", async () => {
  let requests = 0;
  let failed = false;
  const fetchImpl = async (url) => {
    requests++;
    if (!failed) {
      failed = true;
      return new Response(null, { status: 503 });
    }
    return Response.json({
      data: url.endsWith("/models")
        ? catalog
        : [
            { model_id: analysisModel, supported_parameters: ["tools"] },
            { model_id: verificationModel },
          ],
    });
  };
  const options = {
    apiKey: "test",
    analysisModel,
    verificationModel,
    fetchImpl,
    signal: new AbortController().signal,
  };
  await checkAnalysisModels(options);
  assert.equal(requests, 3);
  await checkAnalysisModels(options);
  assert.equal(requests, 3);
  await checkAnalysisModels({ ...options, apiKey: "other" });
  assert.equal(requests, 5);
});

test("ZDR route without tool support is rejected even if catalog supports tools", async () => {
  await assert.rejects(
    check([
      { model_id: analysisModel, supported_parameters: [] },
      { model_id: verificationModel },
    ]),
    /ZDR tool/,
  );
});
