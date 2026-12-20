import { test } from "node:test";
import assert from "node:assert/strict";
import { buildVerificationSupplement } from "../../src/services/analysisEvidence.js";

test("larger verification budget preserves a long critical observation", () => {
  const registry = {
    T1: {
      source: "terminal",
      observedAt: "event",
      entries: [
        { kind: "terminal", anchor: true, text: "failure\n".repeat(6000) },
      ],
    },
  };
  assert.equal(
    buildVerificationSupplement(registry).criticalContextLimited,
    true,
  );
  assert.equal(
    buildVerificationSupplement(registry, { maxTotalChars: 400000 })
      .criticalContextLimited,
    false,
  );
});

test("duplicate omitted critical item is covered only by complete same-time observation", () => {
  const entry = {
    kind: "terminal",
    anchor: true,
    text: "failure\n".repeat(3750),
  };
  const registry = Object.fromEntries(
    Array.from({ length: 8 }, (_, index) => [
      `T${index}`,
      {
        source: "terminal",
        observedAt: "event",
        query: { offset: index },
        entries: [entry],
      },
    ]),
  );
  assert.equal(
    buildVerificationSupplement(registry).criticalContextLimited,
    false,
  );
  registry.T7.observedAt = "later";
  assert.equal(
    buildVerificationSupplement(registry).criticalContextLimited,
    true,
  );
});
