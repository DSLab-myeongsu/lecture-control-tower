import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { openDevelopmentWorkspace } from "../dev-workspace.mjs";
import { projectRoot } from "../project-paths.mjs";

for (const platform of ["win32", "darwin", "linux"]) {
  test(`${platform}: opens the repository test workspace without a separate profile`, async () => {
    const childProcess = new EventEmitter();
    let unreferenced = false;
    childProcess.unref = () => {
      unreferenced = true;
    };
    const connectionIdentity = {
      serverUrl: "http://localhost:3000",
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
    };
    const launch = openDevelopmentWorkspace({
      projectRoot,
      platform,
      environment,
      connectionIdentity,
      pathExists: () => false,
      spawnProcess(command, args, options) {
        assert.equal(command, platform === "win32" ? "code.cmd" : "code");
        assert.deepEqual(args, [
          "--new-window",
          `--extensionDevelopmentPath=${resolve(projectRoot, "extension/vscode-extension")}`,
          `--extensionEnvironment=${JSON.stringify({ LCT_DEV_CONNECTION: JSON.stringify(connectionIdentity) })}`,
          "--folder-uri",
          pathToFileURL(resolve(projectRoot, "test-workspace")).href,
        ]);
        for (const key of [
          "LCT_DEV_CONNECTION",
          "LCT_DEV_LAUNCH_TOKEN",
          "STUDENT_ACCESS_CODE",
          "DASHBOARD_ACCESS_CODE",
          "INSTRUCTOR_ACCESS_CODE",
          "OPENROUTER_API_KEY",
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
      environment: { ...process.env, LCT_CODE_EXE: invalidExecutable },
      reportError: () => {},
    }),
    /VS Code 실행 실패/,
  );
});
