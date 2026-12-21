import { test } from "node:test";
import assert from "node:assert/strict";
import { buildVerificationSupplement } from "../../src/services/analysisEvidence.js";
import { observationFingerprints } from "../../src/services/errorAnalysis.js";

test("identical observations share verification space without losing IDs", () => {
  const evidence = {
    source: "terminal",
    observedAt: "2026-12-20",
    entries: [{ kind: "terminal", anchor: true, text: "x".repeat(30000) }],
  };
  const registry = Object.fromEntries(
    Array.from({ length: 10 }, (_, index) => [
      `T${index}`,
      structuredClone(evidence),
    ]),
  );
  const result = buildVerificationSupplement(registry);
  assert.equal(result.criticalContextLimited, false);
  assert.equal(result.observations.length, 1);
  assert.equal(result.observations[0].equivalentIds.length, 9);
  registry.T9.observedAt = "2026-12-21";
  assert.equal(buildVerificationSupplement(registry).observations.length, 2);
});

test("empty successful diagnostic pages can provide new observations", () => {
  const evidence = {
    source: "get_diagnostics",
    entries: [],
    summary: { returnedCount: 0 },
    query: { offset: 0 },
  };
  assert.equal(observationFingerprints({ T1: evidence }).length, 1);
  assert.equal(
    observationFingerprints({
      T1: evidence,
      T2: { ...evidence, observedAt: "later" },
    }).length,
    1,
  );
  assert.equal(
    observationFingerprints({
      T1: evidence,
      T2: { ...evidence, query: { offset: 1 } },
    }).length,
    2,
  );
});
