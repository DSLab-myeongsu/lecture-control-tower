const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const {
  cp,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
} = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { resolve } = require("node:path");

test("development debug host and production package inputs are isolated", async (context) => {
  const extensionRoot = resolve(__dirname, "../..");
  const fixtureRoot = await mkdtemp(resolve(tmpdir(), "lct-vscode-build-"));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  const fixture = resolve(fixtureRoot, "extension/vscode-extension");
  await mkdir(fixture, { recursive: true });
  // 실제 컴파일러를 사용하되 작업 중인 확장의 결과물은 수정하지 않는다.
  await symlink(
    resolve(extensionRoot, "node_modules"),
    resolve(fixture, "node_modules"),
    "junction",
  );
  await cp(
    resolve(extensionRoot, "../../shared"),
    resolve(fixtureRoot, "shared"),
    { recursive: true },
  );
  for (const name of ["build.mjs", "package.json", "src", "tsconfig.json"]) {
    await cp(resolve(extensionRoot, name), resolve(fixture, name), {
      recursive: true,
    });
  }
  const build = (args, environment) => {
    const result = spawnSync(process.execPath, ["build.mjs", ...args], {
      cwd: fixture,
      env: { ...process.env, NODE_ENV: environment },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
  };
  const productionRoot = resolve(fixture, "dist/extension");
  const developmentRoot = resolve(fixture, "dist/development");
  const productionMarker = resolve(productionRoot, ".build-id");
  build(["--production"], "development");
  const productionDigest = await readFile(productionMarker);
  const productionEntry = await readFile(
    resolve(productionRoot, "extension.js"),
  );
  build([], "production");

  const developmentManifest = JSON.parse(
    await readFile(resolve(developmentRoot, "package.json"), "utf8"),
  );
  const originalManifest = JSON.parse(
    await readFile(resolve(fixture, "package.json"), "utf8"),
  );
  assert.deepEqual(developmentManifest, {
    ...originalManifest,
    main: "./extension/extension.js",
  });
  assert.ok(existsSync(resolve(developmentRoot, developmentManifest.main)));
  assert.ok(existsSync(resolve(developmentRoot, "extension/extension.js.map")));
  assert.ok(!existsSync(resolve(productionRoot, "extension.js.map")));
  // 두 배포 모드에 외부 프로젝트 경로가 필요 없는 동일한 공통 포매터를 포함한다.
  const sharedFormatter = await readFile(
    resolve(fixtureRoot, "shared/console-format.cjs"),
  );
  assert.deepEqual(
    await readFile(resolve(productionRoot, "logging/console-format.cjs")),
    sharedFormatter,
  );
  assert.deepEqual(
    await readFile(
      resolve(developmentRoot, "extension/logging/console-format.cjs"),
    ),
    sharedFormatter,
  );
  assert.deepEqual(await readFile(productionMarker), productionDigest);
  assert.deepEqual(
    await readFile(resolve(productionRoot, "extension.js")),
    productionEntry,
  );
  const developmentMarker = resolve(developmentRoot, "extension/.build-id");
  const developmentDigest = await readFile(developmentMarker);
  build(["--production"], "development");
  assert.deepEqual(await readFile(developmentMarker), developmentDigest);
});
