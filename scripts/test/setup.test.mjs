import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setup } from "../setup.mjs";

function createFixture(testContext) {
  const rootDirectory = mkdtempSync(resolve(tmpdir(), "lct-setup-"));
  testContext.after(() =>
    rmSync(rootDirectory, { recursive: true, force: true }),
  );

  const npmCliPath = resolve(rootDirectory, "npm-cli.js");
  const serverDirectory = resolve(rootDirectory, "backend/server");
  mkdirSync(serverDirectory, { recursive: true });
  writeFileSync(npmCliPath, "");
  writeFileSync(
    resolve(serverDirectory, ".env.example"),
    "LECTURE_NAME=example\n",
  );

  const commands = [];
  return {
    rootDirectory,
    npmCliPath,
    envFile: resolve(serverDirectory, ".env"),
    commands,
    options: {
      rootDirectory,
      npmCliPath,
      resolveUv: async () => "test-uv",
      executeStep: (label, command, args, cwd) =>
        commands.push({ label, command, args, cwd }),
    },
  };
}

test("setup installs all components and creates the server environment", async (testContext) => {
  const fixture = createFixture(testContext);
  await setup(fixture.options);

  const expectedComponents = [
    ".",
    "backend/server",
    "frontend/dashboard",
    "extension/student-extension",
    "extension/chrome-extension",
  ];
  assert.deepEqual(
    fixture.commands.slice(0, -1),
    expectedComponents.map((component) => ({
      label: `${component}: npm ci`,
      command: process.execPath,
      args: [fixture.npmCliPath, "ci"],
      cwd: resolve(fixture.rootDirectory, component),
    })),
  );
  assert.deepEqual(fixture.commands.at(-1), {
    label: "backend/lecture-survey: uv sync",
    command: "test-uv",
    args: [
      "sync",
      "--project",
      resolve(fixture.rootDirectory, "backend/lecture-survey"),
    ],
    cwd: fixture.rootDirectory,
  });
  assert.equal(readFileSync(fixture.envFile, "utf8"), "LECTURE_NAME=example\n");
});

test("setup preserves the existing server environment", async (testContext) => {
  const fixture = createFixture(testContext);
  writeFileSync(fixture.envFile, "LECTURE_NAME=custom\n");
  await setup(fixture.options);
  assert.equal(readFileSync(fixture.envFile, "utf8"), "LECTURE_NAME=custom\n");
});

test("setup stops on installation failure without creating an environment file", async (testContext) => {
  const fixture = createFixture(testContext);
  await assert.rejects(
    setup({
      ...fixture.options,
      executeStep(label) {
        fixture.commands.push(label);
        throw new Error("installation failed");
      },
    }),
    /installation failed/,
  );
  assert.deepEqual(fixture.commands, [".: npm ci"]);
  assert.equal(existsSync(fixture.envFile), false);
});

test("setup does not install dependencies when uv preparation fails", async (testContext) => {
  const fixture = createFixture(testContext);
  await assert.rejects(
    setup({
      ...fixture.options,
      resolveUv: async () => {
        throw new Error("uv unavailable");
      },
    }),
    /uv unavailable/,
  );
  assert.deepEqual(fixture.commands, []);
  assert.equal(existsSync(fixture.envFile), false);
});

test("setup requires the npm entry point before installing anything", async (testContext) => {
  const fixture = createFixture(testContext);
  await assert.rejects(
    setup({
      ...fixture.options,
      npmCliPath: "",
      resolveUv: async () => assert.fail("uv must not be checked"),
    }),
    /npm run setup/,
  );
  assert.deepEqual(fixture.commands, []);
});

test("setup preserves an existing environment without a template", async (testContext) => {
  const fixture = createFixture(testContext);
  writeFileSync(fixture.envFile, "LECTURE_NAME=custom\n");
  rmSync(resolve(fixture.rootDirectory, "backend/server/.env.example"));
  await setup(fixture.options);
  assert.equal(readFileSync(fixture.envFile, "utf8"), "LECTURE_NAME=custom\n");
});

test("setup fails when both the environment and template are missing", async (testContext) => {
  const fixture = createFixture(testContext);
  rmSync(resolve(fixture.rootDirectory, "backend/server/.env.example"));
  await assert.rejects(setup(fixture.options), { code: "ENOENT" });
  assert.equal(existsSync(fixture.envFile), false);
});
