import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareDevelopmentExtension } from "../prepare-dev-extension.mjs";

test("패키징 실패 시 설치하지 않고 서버 실행을 유지한다", async () => {
  const warnings = [];
  const result = await prepareDevelopmentExtension({
    packageExtension: async () => { throw new Error("package failed"); },
    installExtension: () => assert.fail("installation must not run"),
    warn: message => warnings.push(message),
  });
  assert.equal(result, false);
  assert.match(warnings[0], /package failed/);
});

test("설치 실패 시 오류를 기록하고 실행을 유지한다", async () => {
  const warnings = [];
  assert.equal(await prepareDevelopmentExtension({
    packageExtension: async () => {},
    installExtension: () => ({ status: 1 }),
    warn: message => warnings.push(message),
  }), false);
  assert.match(warnings[0], /exit 1/);
});

test("정상 패키징 및 설치 순서를 유지한다", async () => {
  const steps = [];
  assert.equal(await prepareDevelopmentExtension({
    packageExtension: async () => { steps.push("package"); },
    installExtension: () => { steps.push("install"); return { status: 0 }; },
  }), true);
  assert.deepEqual(steps, ["package", "install"]);
});
