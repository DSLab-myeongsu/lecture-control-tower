import test from "node:test";
import assert from "node:assert/strict";
import { backendArguments } from "../runtime.mjs";

test("only the development backend enables automatic restart", () => {
  assert.deepEqual(backendArguments(), [
    "--use-system-ca",
    "--env-file-if-exists=.env",
    "src/index.js",
  ]);
  assert.deepEqual(backendArguments(true), [
    "--watch",
    "--watch-preserve-output",
    ...backendArguments(),
  ]);
});
