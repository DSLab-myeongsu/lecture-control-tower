import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { setupReports, startReports } from "../reports.mjs";

const venvPython =
  process.platform === "win32" ? "Scripts/python.exe" : "bin/python";

function createFixture(t, { installed = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "lct-reports-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const warn = t.mock.method(process.stderr, "write", () => true);
  const warnings = () => warn.mock.calls.map((call) => call.arguments[0]);
  writeFileSync(join(directory, "cli.py"), "");
  const python = join(directory, ".venv", venvPython);
  if (installed) {
    mkdirSync(dirname(python), { recursive: true });
    writeFileSync(python, "");
  }
  return { directory, python, warnings };
}

test("setup syncs the existing uv project without asking to install uv", async (t) => {
  const { directory, warnings } = createFixture(t);
  const commands = [];
  assert.equal(
    await setupReports({
      directory,
      platform: "linux",
      homeDirectory: directory,
      confirmInstall: () => assert.fail("uv is already installed"),
      execute(command, args, options) {
        commands.push({ command, args, options });
        return true;
      },
    }),
    true,
  );
  assert.deepEqual(
    commands.map(({ command, args }) => [command, ...args]),
    [
      ["uv", "--version"],
      ["uv", "sync", "--locked"],
    ],
  );
  assert.equal(commands[1].options.cwd, directory);
  assert.equal(
    commands[1].options.env.UV_PROJECT_ENVIRONMENT,
    join(directory, ".venv"),
  );
  assert.deepEqual(warnings(), []);
});

for (const platform of ["win32", "darwin", "linux"]) {
  test(`setup installs uv on ${platform} only after consent and syncs without refreshing PATH`, async (t) => {
    const { directory, warnings } = createFixture(t, { installed: false });
    const executableName = platform === "win32" ? "uv.exe" : "uv";
    const installerCommand = platform === "win32" ? "powershell.exe" : "sh";
    const installerDirectory = join(directory, ".local", "bin");
    const uvPath = join(installerDirectory, executableName);
    const events = [];
    let installed = false;

    assert.equal(
      await setupReports({
        directory,
        platform,
        homeDirectory: directory,
        confirmInstall: async () => {
          events.push("consent");
          return true;
        },
        execute(command, args, options) {
          if (args[0] === "--version") return installed && command === uvPath;
          if (command === installerCommand) {
            events.push("install");
            assert.equal(options.env.UV_INSTALL_DIR, installerDirectory);
            assert.match(
              args.join(" "),
              platform === "win32" ? /install\.ps1/ : /install\.sh/,
            );
            installed = true;
            return true;
          }
          assert.equal(command, uvPath);
          assert.deepEqual(args, ["sync", "--locked"]);
          assert.equal(options.cwd, directory);
          assert.equal(
            options.env.UV_PROJECT_ENVIRONMENT,
            join(directory, ".venv"),
          );
          events.push("sync");
          return true;
        },
      }),
      true,
    );
    assert.deepEqual(events, ["consent", "install", "sync"]);
    assert.deepEqual(warnings(), []);
  });
}

test("setup finds uv in its user installation directory even if PATH is stale", async (t) => {
  const { directory, warnings } = createFixture(t, { installed: false });
  const uvPath = join(directory, ".local", "bin", "uv");
  const commands = [];
  assert.equal(
    await setupReports({
      directory,
      platform: "linux",
      homeDirectory: directory,
      confirmInstall: () => assert.fail("uv exists outside PATH"),
      execute(command, args) {
        commands.push([command, ...args]);
        return command === uvPath;
      },
    }),
    true,
  );
  assert.deepEqual(commands, [
    ["uv", "--version"],
    [uvPath, "--version"],
    [uvPath, "sync", "--locked"],
  ]);
  assert.deepEqual(warnings(), []);
});

test("setup skips the optional report when uv installation is declined", async (t) => {
  const { directory, warnings } = createFixture(t, { installed: false });
  let asked = false;
  assert.equal(
    await setupReports({
      directory,
      platform: "linux",
      homeDirectory: directory,
      confirmInstall: async () => {
        asked = true;
        return false;
      },
      execute(_command, args) {
        assert.deepEqual(args, ["--version"]);
        return false;
      },
    }),
    false,
  );
  assert.equal(asked, true);
  assert.match(warnings()[0], /설치를 건너뛰었습니다/);
});

test("setup skips the optional report on unsupported platforms without installing uv", async (t) => {
  const { directory, warnings } = createFixture(t, { installed: false });
  assert.equal(
    await setupReports({
      directory,
      platform: "freebsd",
      homeDirectory: directory,
      confirmInstall: () => assert.fail("no installer is available"),
      execute(_command, args) {
        assert.deepEqual(args, ["--version"]);
        return false;
      },
    }),
    false,
  );
  assert.match(warnings()[0], /직접 설치/);
});

for (const installerSucceeded of [false, true]) {
  test(`setup skips the report if uv installation ${installerSucceeded ? "does not produce an executable" : "fails"}`, async (t) => {
    const { directory, warnings } = createFixture(t, { installed: false });
    assert.equal(
      await setupReports({
        directory,
        platform: "linux",
        homeDirectory: directory,
        confirmInstall: async () => true,
        execute(command, args) {
          if (args[0] === "--version") return false;
          assert.equal(command, "sh");
          return installerSucceeded;
        },
      }),
      false,
    );
    assert.match(warnings()[0], /uv 설치에 실패/);
  });
}

test("setup reports a locked sync failure without throwing", async (t) => {
  const { directory, warnings } = createFixture(t);
  assert.equal(
    await setupReports({
      directory,
      platform: "linux",
      homeDirectory: directory,
      confirmInstall: () => assert.fail(),
      execute(_command, args) {
        return args[0] === "--version";
      },
    }),
    false,
  );
  assert.match(warnings()[0], /Python 환경 설치에 실패/);
});

test("setup does nothing when the optional report module is absent", async (t) => {
  const { directory, warnings } = createFixture(t);
  rmSync(join(directory, "cli.py"));
  assert.equal(
    await setupReports({
      directory,
      confirmInstall: () => assert.fail(),
      execute: () => assert.fail(),
    }),
    false,
  );
  assert.deepEqual(warnings(), []);
});

test("a stopped report feature restarts alone until the service stops", async (t) => {
  const { directory, python, warnings } = createFixture(t);
  const children = [];
  let stopping = false;
  startReports(
    (args, cwd, env, executable) => {
      assert.deepEqual(
        [args, cwd, executable],
        [["cli.py"], directory, python],
      );
      assert.equal(env.PYTHONUTF8, "1");
      children.push(new EventEmitter());
      return children.at(-1);
    },
    () => stopping,
    { directory, delays: [5] },
  );
  assert.equal(children.length, 1);
  children[0].emit("error", new Error("ENOENT"));
  children[0].emit("close", -2, null);
  await delay(50);
  assert.equal(children.length, 2);
  assert.equal(warnings().length, 1);
  children[1].emit("close", 1, null);
  await delay(50);
  assert.equal(children.length, 3);
  stopping = true;
  children[2].emit("close", null, "SIGTERM");
  await delay(50);
  assert.equal(children.length, 3);
  assert.equal(warnings().length, 2);
});

test("a missing environment only leaves a message", (t) => {
  const { directory, warnings } = createFixture(t, { installed: false });
  startReports(
    () => assert.fail(),
    () => false,
    { directory },
  );
  assert.match(warnings()[0], /npm run setup/);
});

test("a setting error is not retried", async (t) => {
  const { directory, warnings } = createFixture(t);
  const children = [];
  startReports(
    () => children[children.push(new EventEmitter()) - 1],
    () => false,
    { directory, delays: [5] },
  );
  children[0].emit("close", 2, null);
  await delay(50);
  assert.equal(children.length, 1);
  assert.match(warnings()[0], /설정을 고친 뒤/);
});
