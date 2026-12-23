import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { summarizeTestOutput } from "../test-output.mjs";

test("successful tests show counts without listing individual cases", () => {
  const output = "✔ some test\nℹ tests 1\nℹ pass 1\nℹ fail 0\n";
  assert.equal(
    summarizeTestOutput(output, true),
    "ℹ tests 1\nℹ pass 1\nℹ fail 0",
  );
});
test("failed tests retain assertion diagnostics and stack trace", () => {
  const output =
    "✔ passed\nℹ tests 2\nℹ pass 1\nℹ fail 1\n✖ failing tests:\n\n✖ case\nAssertionError: expected true\n    at test.js:5\n";
  assert.match(
    summarizeTestOutput(output, false),
    /✖ case\nAssertionError: expected true\n    at test.js:5/,
  );
  assert.doesNotMatch(summarizeTestOutput(output, false), /✔ passed/);
  assert.equal(
    summarizeTestOutput("fatal runtime error\n", false),
    "fatal runtime error",
  );
});

test("file-loading failures preserve the underlying import error from Node", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-test-output-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const passingFile = join(root, "passing.test.mjs");
  const failingFile = join(root, "failing.test.mjs");
  writeFileSync(
    passingFile,
    'import test from "node:test"; test("successful case", () => {});',
  );
  writeFileSync(failingFile, 'import "./missing-module.mjs";');
  // 상위 테스트 러너의 자식 프로세스 플래그를 별도 실행에 전달하지 않는다.
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  const result = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=spec", passingFile, failingFile],
    { encoding: "utf8", env: environment },
  );
  assert.equal(result.status, 1, result.stderr || result.stdout);
  const summary = summarizeTestOutput(result.stdout, false);
  assert.match(summary, /ERR_MODULE_NOT_FOUND/);
  assert.match(summary, /missing-module\.mjs/);
  assert.match(summary, /ℹ pass 1/);
  assert.match(summary, /ℹ fail 1/);
  assert.doesNotMatch(summary, /✔ successful case/);
});
