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
  t.mock.method(console, "log", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const warnings = () => warn.mock.calls.map((call) => call.arguments[0]);
  writeFileSync(join(directory, "cli.py"), "");
  const python = join(directory, ".venv", venvPython);
  if (installed) {
    mkdirSync(dirname(python), { recursive: true });
    writeFileSync(python, "");
  }
  return { directory, python, warnings };
}

test("setup reuses a working Python environment", (t) => {
  const { directory, python, warnings } = createFixture(t);
  const commands = [];
  const execute = (command, args) => commands.push([command, ...args]);
  assert.equal(setupReports({ directory, execute }), true);
  assert.ok(commands.every(([command]) => command === python));
  assert.ok(commands.at(-1).includes("requirements.txt"));
  assert.equal(commands.flat().includes("venv"), false);
  assert.deepEqual(warnings(), []);
});

test("setup creates the environment and failures do not throw", (t) => {
  const { directory, warnings } = createFixture(t, { installed: false });
  const steps = [];
  const failAt = (name) => (command, args) => {
    const step = ["-c", "venv", "pip"].find((value) => args.includes(value));
    steps.push(step);
    return step !== name;
  };
  assert.equal(setupReports({ directory, execute: failAt() }), true);
  assert.deepEqual(steps, ["-c", "venv", "pip"]);
  for (const name of ["-c", "venv", "pip"])
    assert.equal(setupReports({ directory, execute: failAt(name) }), false);
  assert.equal(warnings().length, 3);
  assert.match(warnings()[0], /Python 3\.11 이상/);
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
