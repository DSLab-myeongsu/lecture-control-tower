import test from "node:test";
import assert from "node:assert/strict";
import { backendArguments } from "../runtime.mjs";

test("backend runs directly in both environments so the launcher owns its lifecycle", () => {
  assert.deepEqual(backendArguments(), [
    "--use-system-ca",
    "--env-file-if-exists=.env",
    "src/index.js",
  ]);
  assert.deepEqual(backendArguments(true), backendArguments());
});
