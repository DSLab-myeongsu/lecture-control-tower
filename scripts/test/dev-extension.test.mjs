import { test } from "node:test";
import assert from "node:assert/strict";
import { installDevelopmentExtension } from "../dev-extension.mjs";

test("Windows uses the official launcher instead of an internal cli.js path", () => {
  const launcher = "C:\\VS Code\\bin\\code.cmd";
  const result = installDevelopmentExtension({
    packagePath: "C:\\project\\student.vsix", platform: "win32",
    environment: { LCT_CODE_EXE: "C:\\VS Code\\Code.exe", VSCODE_IPC_HOOK_CLI: "old", ELECTRON_RUN_AS_NODE: "1" },
    pathExists: path => path === launcher,
    spawnSync(command, args, options) {
      assert.equal(command, launcher);
      assert.deepEqual(args, ["--install-extension", "C:\\project\\student.vsix", "--force"]);
      assert.equal(options.env.ELECTRON_RUN_AS_NODE, undefined);
      assert.equal(options.env.VSCODE_IPC_HOOK_CLI, undefined);
      return { status: 0 };
    },
  });
  assert.equal(result.status, 0);
});
test("Windows falls back to PATH when no launcher is found", () => {
  installDevelopmentExtension({ packagePath: "student.vsix", platform: "win32", environment: {}, pathExists: () => false,
    spawnSync(command) { assert.equal(command, "code.cmd"); return { status: 0 }; } });
});
