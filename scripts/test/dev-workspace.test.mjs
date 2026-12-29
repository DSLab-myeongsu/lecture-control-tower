import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { openDevelopmentWorkspace } from "../dev-workspace.mjs";
import { projectRoot } from "../project-paths.mjs";

for (const platform of ["win32", "darwin", "linux"]) {
  test(`${platform}: opens a new practice window without placing the ticket in CLI arguments`, async () => {
    const childProcess = new EventEmitter();
    let unreferenced = false;
    childProcess.unref = () => {
      unreferenced = true;
    };
    const connectionIdentity = {
      serverUrl: "http://127.0.0.1:3000",
      ticket: "test-ticket",
    };
    const environment = {
      PATH: "test",
      VSCODE_IPC_HOOK_CLI: "old-instance",
      ELECTRON_RUN_AS_NODE: "1",
      LCT_DEV_CONNECTION: "expired-ticket",
      LCT_DEV_LAUNCH_TOKEN: "server-only",
      STUDENT_ACCESS_CODE: "server-only",
      DASHBOARD_ACCESS_CODE: "server-only",
      INSTRUCTOR_ACCESS_CODE: "server-only",
      OPENROUTER_API_KEY: "server-only",
      REPORT_OPENROUTER_API_KEY: "server-only",
      TAVILY_API_KEY: "server-only",
      REPORT_TAVILY_API_KEY: "server-only",
      CLOUDFLARE_TUNNEL_TOKEN: "server-only",
      TUNNEL_TOKEN: "server-only",
    };
    const launch = openDevelopmentWorkspace({
      projectRoot,
      findEligibleWindows: () => [],
      platform,
      environment,
      connectionIdentity,
      prepareLaunch(root, identity) {
        assert.equal(root, projectRoot);
        assert.deepEqual(identity, connectionIdentity);
        return { workspace: resolve(root, "test-workspace"), cancel() {} };
      },
      pathExists: () => false,
      spawnProcess(command, args, options) {
        assert.equal(command, platform === "win32" ? "code.cmd" : "code");
        assert.deepEqual(args, [
          "--new-window",
          resolve(projectRoot, "test-workspace"),
        ]);
        assert.ok(!args.join(" ").includes(connectionIdentity.ticket));
        for (const key of [
          "LCT_DEV_CONNECTION",
          "LCT_DEV_LAUNCH_TOKEN",
          "STUDENT_ACCESS_CODE",
          "DASHBOARD_ACCESS_CODE",
          "INSTRUCTOR_ACCESS_CODE",
          "OPENROUTER_API_KEY",
          "REPORT_OPENROUTER_API_KEY",
          "TAVILY_API_KEY",
          "REPORT_TAVILY_API_KEY",
          "CLOUDFLARE_TUNNEL_TOKEN",
          "TUNNEL_TOKEN",
        ])
          assert.equal(options.env[key], undefined);
        assert.equal(options.env.VSCODE_IPC_HOOK_CLI, undefined);
        assert.equal(options.env.ELECTRON_RUN_AS_NODE, undefined);
        assert.equal(options.detached, true);
        return childProcess;
      },
    });
    childProcess.emit("spawn");
    childProcess.emit("exit", 0);
    await launch;
    assert.equal(unreferenced, true);
    assert.equal(environment.VSCODE_IPC_HOOK_CLI, "old-instance");
    assert.ok(existsSync(resolve(projectRoot, "test-workspace")));
  });
}

test("VS Code launch failures are reported without stopping the server", async () => {
  const childProcess = new EventEmitter();
  childProcess.unref = () => {};
  const errors = [];
  const launch = openDevelopmentWorkspace({
    projectRoot,
    findEligibleWindows: () => [],
    connectionIdentity: { ticket: "test-ticket" },
    prepareLaunch: (root) => ({
      workspace: resolve(root, "test-workspace"),
      cancel() {},
    }),
    environment: { LCT_CODE_EXE: "custom-code" },
    spawnProcess(command) {
      assert.equal(command, "custom-code");
      return childProcess;
    },
    reportError: (message) => errors.push(message),
  });
  childProcess.emit("error", new Error("ENOENT"));
  await assert.rejects(launch, /ENOENT/);
  assert.match(errors[0], /ENOENT/);
});

test("CLI failure after spawn rejects the development launch request", async () => {
  const childProcess = new EventEmitter();
  childProcess.unref = () => {};
  const launch = openDevelopmentWorkspace({
    projectRoot,
    findEligibleWindows: () => [],
    connectionIdentity: { ticket: "test-ticket" },
    prepareLaunch: (root) => ({
      workspace: resolve(root, "test-workspace"),
      cancel() {},
    }),
    spawnProcess: () => childProcess,
    reportError: () => {},
  });
  childProcess.emit("spawn");
  childProcess.emit("exit", 1);
  await assert.rejects(launch, /VS Code 실행 실패/);
});

test("a missing VS Code executable reports a real process startup failure", async () => {
  const invalidExecutable = resolve(
    projectRoot,
    "not-installed-code-executable",
  );
  await assert.rejects(
    openDevelopmentWorkspace({
      projectRoot,
      findEligibleWindows: () => [],
      connectionIdentity: { ticket: "test-ticket" },
      prepareLaunch: (root) => ({
        workspace: resolve(root, "test-workspace"),
        cancel() {},
      }),
      environment: { ...process.env, LCT_CODE_EXE: invalidExecutable },
      reportError: () => {},
    }),
    /VS Code 실행 실패/,
  );
});

test("development launch reuses an eligible window and requests test-workspace", async () => {
  const connectionIdentity = {
    serverUrl: "http://127.0.0.1:3000",
    ticket: "test-ticket",
  };
  const calls = [];
  await openDevelopmentWorkspace({
    projectRoot,
    connectionIdentity,
    findEligibleWindows: () => [{ hostId: "eligible-window" }],
    prepareTargetedLaunch(hostId, identity, options) {
      calls.push({ hostId, identity, options });
      return { cancel: () => false };
    },
    scheduleFallback: () => {},
    spawnProcess: () =>
      assert.fail("기존 연동 가능 창이 있으므로 새 창을 실행하지 않는다."),
  });
  assert.deepEqual(calls, [
    {
      hostId: "eligible-window",
      identity: connectionIdentity,
      options: { projectRoot, openPracticeWorkspace: true },
    },
  ]);
});

test("development launch falls back to a new practice window if the registered window closes", async () => {
  let fallback;
  const child = new EventEmitter();
  child.unref = () => {};
  let spawned = false;
  await openDevelopmentWorkspace({
    projectRoot,
    connectionIdentity: { ticket: "test-ticket" },
    findEligibleWindows: () => [{ hostId: "closed-window" }],
    prepareTargetedLaunch: () => ({ cancel: () => true }),
    scheduleFallback: (callback) => {
      fallback = callback;
    },
    prepareLaunch: (root) => ({
      workspace: resolve(root, "test-workspace"),
      cancel() {},
    }),
    spawnProcess(_command, args) {
      spawned = true;
      assert.deepEqual(args, [
        "--new-window",
        resolve(projectRoot, "test-workspace"),
      ]);
      queueMicrotask(() => child.emit("exit", 0));
      return child;
    },
  });
  assert.equal(spawned, false);
  fallback();
  assert.equal(spawned, true);
});
