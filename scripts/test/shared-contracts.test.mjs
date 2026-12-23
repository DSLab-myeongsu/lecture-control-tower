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
