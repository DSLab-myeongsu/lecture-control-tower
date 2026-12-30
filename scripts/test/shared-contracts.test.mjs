import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { projectRoot } from "../project-paths.mjs";

for (const file of ["vscodeTools.cjs", "terminalEvidence.cjs"]) {
  test(`${file}: server and independently packaged VSIX use identical contracts`, () => {
    const read = (directory) =>
      readFileSync(resolve(projectRoot, directory, file), "utf8").replace(
        /\r\n/g,
        "\n",
      );
    assert.equal(
      read("server/src/services"),
      read("extension/vscode-extension/src/capture"),
    );
  });
}

test("all project packages and manifests use version 1.0.0", () => {
  const read = (path) => readFileSync(resolve(projectRoot, path), "utf8");
  for (const component of [
    ".",
    "server",
    "dashboard",
    "extension/chrome-extension",
    "extension/vscode-extension",
  ]) {
    assert.equal(
      JSON.parse(read(`${component}/package.json`)).version,
      "1.0.0",
    );
    assert.equal(
      JSON.parse(read(`${component}/package-lock.json`)).packages[""].version,
      "1.0.0",
    );
  }
  assert.equal(
    JSON.parse(read("extension/chrome-extension/public/manifest.json")).version,
    "1.0.0",
  );
  assert.match(read("report/pyproject.toml"), /^version = "1\.0\.0"$/m);
  assert.match(
    read("report/uv.lock"),
    /name = "lecture-control-tower-report"\r?\nversion = "1\.0\.0"/,
  );
});
