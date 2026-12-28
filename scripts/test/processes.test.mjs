import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { captureToolOutput } from "../processes.mjs";

test("captureToolOutput redacts tunnel tokens from diagnostic output", () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr });
  const errors = [];
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error(message) {
      errors.push(message);
    },
  };
  const showDiagnostics = captureToolOutput(child, logger, {
    environment: { CLOUDFLARE_TUNNEL_TOKEN: "secret-tunnel-token-123" },
  });
  stderr.end("failed with token secret-tunnel-token-123\n");
  stdout.end();
  showDiagnostics();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /\[REDACTED\]/);
  assert.doesNotMatch(errors[0], /secret-tunnel-token-123/);
});

const managerUrl = new URL("../processes.mjs", import.meta.url).href;

for (const inputMode of [
  "stdin",
  ...(process.platform !== "win32" ? ["SIGINT"] : []),
]) {
  test(`one ${inputMode} shutdown terminates managed child and logs completion`, async (t) => {
    const childCode = String.raw`
      process.on("SIGTERM", () => {
        process.stdout.write("정리 중 · 자식 종료 완료\n");
        process.exit(0);
      });
      console.log("READY " + process.pid);
      setInterval(() => {}, 1000);
    `;
    const managerCode = `
      import { createProcessManager } from ${JSON.stringify(managerUrl)};
      const processes = createProcessManager();
      process.stdin.resume();
      process.stdin.once("end", () => { process.stdin.destroy(); processes.stop(); });
      processes.spawnManaged(["-e", ${JSON.stringify(childCode)}], ".", process.env, process.execPath, "inherit");
      processes.onStop(() => process.stdin.destroy());
    `;
    const manager = spawn(
      process.execPath,
      ["--input-type=module", "-e", managerCode],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    t.after(() => {
      if (manager.exitCode === null) manager.kill();
    });
    let stdout = "",
      stderr = "",
      childPid;
    manager.stdout.setEncoding("utf8");
    manager.stderr.setEncoding("utf8");
    const closed = once(manager, "close");
    const timer = setTimeout(() => manager.kill("SIGKILL"), 8000);
    t.after(() => clearTimeout(timer));
    manager.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (!childPid && (childPid = Number(stdout.match(/READY (\d+)/)?.[1]))) {
        if (inputMode === "SIGINT") manager.kill("SIGINT");
        else manager.stdin.end();
      }
    });
    manager.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const [code, signal] = await closed;
    assert.equal(signal, null, stdout + stderr);
    assert.equal(code, 0, stdout + stderr);
    assert.ok(childPid);
    assert.match(stdout, /구성 요소 종료 중/);
    assert.match(stdout, /구성 요소 종료 완료/);
    assert.doesNotMatch(
      stdout + stderr,
      /Traceback|비정상 종료|제한 시간 초과/,
    );
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
  });
}
