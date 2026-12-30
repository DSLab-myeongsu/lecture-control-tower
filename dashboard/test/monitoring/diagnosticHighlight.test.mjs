import test from "node:test";
import assert from "node:assert/strict";
import { diagnosticLineClass } from "../../src/features/studentWork/utils/diagnosticHighlight.ts";

test("selected errors use the original focus style; warnings use yellow focus", () => {
  assert.equal(diagnosticLineClass(false, "errors"), "lct-work-line focused");
  assert.equal(
    diagnosticLineClass(false, "warnings"),
    "lct-work-line focused focused-warning",
  );
});

test("selected warning color takes priority when an error shares the same line", () => {
  assert.equal(
    diagnosticLineClass(true, "warnings"),
    "lct-work-line has-error focused focused-warning",
  );
  assert.equal(diagnosticLineClass(true, null), "lct-work-line has-error");
  assert.equal(diagnosticLineClass(false), "lct-work-line");
  assert.equal(
    diagnosticLineClass(false, "information"),
    "lct-work-line focused focused-neutral",
  );
  assert.equal(
    diagnosticLineClass(false, "hints"),
    "lct-work-line focused focused-neutral",
  );
});
