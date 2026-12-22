import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { ensureUv, findUv, resolvePythonExecutable } from "../uv.mjs";

for (const platform of ["win32", "darwin", "linux"]) {
  test(`${platform}: consent installs and verifies uv`, async () => {
    const home = "/home/test";
    const installDirectory = join(home, ".local", "bin");
    const installedExecutable = join(
      installDirectory,
      platform === "win32" ? "uv.exe" : "uv",
    );
    const env = { PATH: "original" };
    let installed = false;

    const spawn = (command, args, options) => {
      if (args[0] === "--version") {
        return { status: installed && command === installedExecutable ? 0 : 1 };
      }

      assert.equal(command, platform === "win32" ? "powershell.exe" : "sh");
      assert.equal(options.env.UV_INSTALL_DIR, installDirectory);
      installed = true;
      return { status: 0 };
    };

    assert.equal(
      await ensureUv({
        platform,
        home,
        env,
        spawn,
        interactive: true,
        confirm: async () => true,
      }),
      installedExecutable,
    );
    assert.equal(env.PATH, "original");

    // 이후 실행 시에도 PATH를 변경하지 않고 설치한 uv 탐색
    assert.equal(findUv({ platform, home, env, spawn }), installedExecutable);
  });
}

test("existing uv skips consent", async () => {
  assert.ok(
    await ensureUv({
      spawn: () => ({ status: 0 }),
      confirm: () => assert.fail(),
    }),
  );
});

test("decline and noninteractive do not install", async () => {
  const spawn = (command, args) => {
    assert.equal(args[0], "--version");
    return { status: 1 };
  };

  await assert.rejects(
    ensureUv({
      platform: "darwin",
      spawn,
      interactive: true,
      confirm: async () => false,
    }),
    /declined/,
  );
  await assert.rejects(
    ensureUv({
      platform: "darwin",
      spawn,
      interactive: false,
      confirm: () => assert.fail(),
    }),
    /required/,
  );
});

test("installer failure stops setup", async () => {
  await assert.rejects(
    ensureUv({
      platform: "darwin",
      spawn: () => ({ status: 1 }),
      interactive: true,
      confirm: async () => true,
    }),
    /installation failed/,
  );
});

test("successful installer without executable stops setup", async () => {
  await assert.rejects(
    ensureUv({
      platform: "darwin",
      spawn: (_, args) => ({ status: args[0] === "--version" ? 1 : 0 }),
      interactive: true,
      confirm: async () => true,
    }),
    /could not be verified/,
  );
});

for (const platform of ["win32", "darwin", "linux"]) {
  test(`${platform}: uses the installed Python interpreter directly`, () => {
    const expectedSuffix = join(
      ".venv",
      ...(platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]),
    );
    const executable = resolvePythonExecutable({
      platform,
      pathExists: (path) => path.endsWith(expectedSuffix),
      spawn: (command, args) => {
        assert.ok(command.endsWith(expectedSuffix));
        assert.deepEqual(args, ["--version"]);
        return { status: 0 };
      },
    });
    assert.ok(executable.endsWith(expectedSuffix));
  });
}

test("Python environment requires setup when the interpreter is missing", () => {
  assert.throws(
    () =>
      resolvePythonExecutable({
        pathExists: () => false,
        spawn: () => assert.fail("Python must not be invoked"),
      }),
    /setup/,
  );
});

test("Python environment rejects an unusable interpreter", () => {
  assert.throws(
    () =>
      resolvePythonExecutable({
        pathExists: () => true,
        spawn: () => ({ status: 1 }),
      }),
    /Python environment/,
  );
});

test("findUv probes duplicate installation paths only once", () => {
  const home = "/test-home";
  const commands = [];
  findUv({
    platform: "linux",
    home,
    env: { UV_INSTALL_DIR: join(home, ".local", "bin") },
    spawn: (command) => {
      commands.push(command);
      return { status: 1 };
    },
  });
  assert.equal(commands.length, 3);
  assert.equal(new Set(commands).size, 3);
});
