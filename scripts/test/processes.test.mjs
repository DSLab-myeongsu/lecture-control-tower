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
      function close() {
        process.stdout.write("정리 중 · 자식 종료 완료\n");
        setTimeout(() => process.exit(0), 100);
      }
      process.stdin.once("end", close);
      process.stdin.resume();
      console.log("READY " + process.pid);
      setInterval(() => {}, 1000);
    `;
    const managerCode = `
      import { createProcessManager } from ${JSON.stringify(managerUrl)};
      const processes = createProcessManager();
      process.stdin.resume();
      process.stdin.once("end", () => { process.stdin.destroy(); processes.stop(); });
      processes.spawnManaged(["-e", ${JSON.stringify(childCode)}], ".", process.env, process.execPath, "inherit", { shutdownPipe: true });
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
    assert.match(stdout, /정리 중 · 자식 종료 완료/);
    assert.equal((stdout.match(/구성 요소 종료 완료/g) ?? []).length, 1);
    assert.doesNotMatch(
      stdout + stderr,
      /Traceback|비정상 종료|제한 시간 초과/,
    );
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
  });
}

test("unresponsive managed process is force-stopped only after the grace period", async (t) => {
  const childCode =
    'console.log("READY "+process.pid); setInterval(()=>{},1000);';
  const managerCode = `
    import { createProcessManager } from ${JSON.stringify(managerUrl)};
    const processes = createProcessManager({ shutdownTimeoutMs: 300 });
    process.stdin.resume();
    process.stdin.once("end", () => { process.stdin.destroy(); processes.stop(); });
    processes.spawnManaged(["-e", ${JSON.stringify(childCode)}], ".", process.env, process.execPath, "inherit", { shutdownPipe: true });
  `;
  const manager = spawn(
    process.execPath,
    ["--input-type=module", "-e", managerCode],
    {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  let output = "",
    childPid,
    requestedAt;
  t.after(() => {
    if (manager.exitCode === null) manager.kill();
    if (childPid) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {}
    }
  });
  manager.stdout.setEncoding("utf8");
  manager.stderr.setEncoding("utf8");
  manager.stdout.on("data", (chunk) => {
    output += chunk;
    if (!childPid && (childPid = Number(output.match(/READY (\d+)/)?.[1]))) {
      requestedAt = Date.now();
      manager.stdin.end();
    }
  });
  manager.stderr.on("data", (chunk) => {
    output += chunk;
  });
  const [code] = await once(manager, "close");
  assert.equal(code, 1, output);
  assert.ok(Date.now() - requestedAt >= 250, output);
  assert.equal((output.match(/정상 종료 제한 시간 초과/g) ?? []).length, 1);
  assert.equal((output.match(/구성 요소 종료 완료/g) ?? []).length, 1);
  assert.match(output, /정상 종료되지 않은 항목 있음/);
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
});

for (const scenario of ["repeat", "child-error", "cleanup-error"]) {
  test(`shutdown reports ${scenario} without hanging or a false success status`, async (t) => {
    const childCode = `
      process.stdin.resume();
      process.stdin.once("end", () => {
        if (${JSON.stringify(scenario)} === "child-error") process.exit(7);
        if (${JSON.stringify(scenario)} === "cleanup-error") process.exit(0);
      });
      console.log("READY " + process.pid);
      setInterval(() => {}, 1000);
    `;
    const managerCode = `
      import { createProcessManager } from ${JSON.stringify(managerUrl)};
      const processes = createProcessManager({ shutdownTimeoutMs: 15000 });
      if (${JSON.stringify(scenario)} === "cleanup-error") {
        processes.onStop(() => { throw new Error("cleanup test failure"); });
      }
      process.stdin.resume();
      process.stdin.once("end", () => {
        process.stdin.destroy();
        processes.stop();
        if (${JSON.stringify(scenario)} === "repeat") {
          setTimeout(() => process.emit("SIGINT"), 100);
        }
      });
      processes.spawnManaged(["-e", ${JSON.stringify(childCode)}], ".", process.env, process.execPath, "inherit", { shutdownPipe: true, label: "TestService" });
    `;
    const manager = spawn(
      process.execPath,
      ["--input-type=module", "-e", managerCode],
      {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let output = "",
      childPid;
    t.after(() => {
      if (manager.exitCode === null) manager.kill();
      if (childPid) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {}
      }
    });
    const timer = setTimeout(() => manager.kill("SIGKILL"), 10000);
    t.after(() => clearTimeout(timer));
    manager.stdout.setEncoding("utf8");
    manager.stderr.setEncoding("utf8");
    manager.stdout.on("data", (chunk) => {
      output += chunk;
      if (!childPid && (childPid = Number(output.match(/READY (\d+)/)?.[1]))) {
        manager.stdin.end();
      }
    });
    manager.stderr.on("data", (chunk) => {
      output += chunk;
    });
    const [code, signal] = await once(manager, "close");
    assert.equal(signal, null, output);
    assert.equal(code, scenario === "repeat" ? 130 : 1, output);
    assert.ok(childPid);
    assert.match(output, /정상 종료되지 않은 항목 있음/);
    assert.doesNotMatch(output, /정상 종료 제한 시간 초과/);
    assert.equal((output.match(/구성 요소 종료 완료/g) ?? []).length, 1);
    if (scenario === "repeat") assert.match(output, /종료 요청 재입력/);
    if (scenario === "child-error")
      assert.match(output, /TestService 종료 실패 \(7\)/);
    if (scenario === "cleanup-error")
      assert.match(output, /종료 리소스 정리 실패/);
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
  });
}
