import { test } from "node:test";
import assert from "node:assert/strict";
import { formatProblemLocation } from "../../src/features/studentWork/utils/problems.ts";

const problem = {
  file: "package.json",
  severity: "errors",
  message: "Property keys must be doublequoted",
  line: 14,
  column: 15,
  source: "json",
  code: "528",
};

test("displays only the relative file path and line", () => {
  assert.equal(formatProblemLocation(problem), "/package.json:14");
  assert.equal(
    formatProblemLocation({ ...problem, file: "project/server/package.json" }, [
      "project",
    ]),
    "/server/package.json:14",
  );
  assert.equal(
    formatProblemLocation({ ...problem, file: "/package.json" }),
    "/package.json:14",
  );
});

test("does not display notebook cell, column, source or code, and handles missing lines", () => {
  assert.equal(
    formatProblemLocation({ ...problem, file: "lab.ipynb", cellIndex: 0 }),
    "/lab.ipynb:14",
  );
  assert.equal(
    formatProblemLocation({ ...problem, line: null }),
    "/package.json",
  );
});
