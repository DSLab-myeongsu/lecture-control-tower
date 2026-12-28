import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildFileTree,
  getExpandedFolderPaths,
  getExplorerRevealFiles,
  getRelativeFilePath,
} from "../../src/features/studentWork/utils/projectPaths.ts";

test("removes only an identified workspace root from the displayed path", () => {
  const rootNames = ["lecture_control_tower_v0.0.1 - 복사본", "other"];
  assert.equal(
    getRelativeFilePath(`${rootNames[0]}/.gitignore`, rootNames),
    ".gitignore",
  );
  assert.equal(
    getRelativeFilePath(`${rootNames[0]}/server/src/main.js`, rootNames),
    "server/src/main.js",
  );
  assert.equal(
    getRelativeFilePath("other\\src\\main.js", rootNames),
    "src/main.js",
  );
  assert.equal(getRelativeFilePath("src/main.js", rootNames), "src/main.js");
  assert.equal(
    getRelativeFilePath("other-extra/main.js", rootNames),
    "other-extra/main.js",
  );
  assert.equal(
    getRelativeFilePath("unknown/src/main.js"),
    "unknown/src/main.js",
  );
});

test("expands every ancestor of open and error files, not unrelated folders or files", () => {
  assert.deepEqual(
    getExpandedFolderPaths([
      "project/src/app/main.py",
      "project/tests/test.py",
      "project/src/app/helper.py",
      "README.md",
      null,
      undefined,
    ]),
    new Set(["project", "project/src", "project/src/app", "project/tests"]),
  );
  assert.deepEqual(getExpandedFolderPaths(["README.md"]), new Set());
});

const explorerSnapshot = {
  activeFile: "project/src/main.py",
  openEditorFiles: ["project/src/main.py", "project/notebooks/lab.ipynb"],
  trigger: "file_saved",
  triggerFile: "project/closed/saved.py",
  tabs: ["project/internal/loaded.py"],
  notebooks: [{ file: "project/cached/old.ipynb" }],
  diagnostics: [
    { file: "project/errors/broken.py", severity: "errors" },
    { file: "project/warnings/check.py", severity: "warnings" },
  ],
};

test("only actual editor tabs, active file and errors reveal their ancestor folders", () => {
  assert.deepEqual(
    getExpandedFolderPaths(getExplorerRevealFiles(explorerSnapshot)),
    new Set(["project", "project/src", "project/notebooks", "project/errors"]),
  );
});

test("previously selected and closed folders are not retained in the next reveal set", () => {
  const selected = getExpandedFolderPaths(
    getExplorerRevealFiles(explorerSnapshot, "project/manual/deep/file.py"),
  );
  assert.ok(selected.has("project/manual/deep"));
  const next = getExpandedFolderPaths(
    getExplorerRevealFiles({
      ...explorerSnapshot,
      activeFile: null,
      openEditorFiles: [],
      diagnostics: [],
    }),
  );
  assert.deepEqual(next, new Set());
});

test("old snapshots do not treat internally loaded documents as open tabs", () => {
  assert.deepEqual(
    getExplorerRevealFiles({ ...explorerSnapshot, openEditorFiles: null }),
    ["project/src/main.py", "project/errors/broken.py"],
  );
});

test("runtime error file and explicitly selected problem files can be revealed", () => {
  const snapshot = {
    ...explorerSnapshot,
    trigger: "notebook_error",
    triggerFile: "project/runtime/lab.ipynb",
  };
  const expanded = getExpandedFolderPaths(
    getExplorerRevealFiles(snapshot, "project/warnings/check.py"),
  );
  assert.ok(expanded.has("project/runtime"));
  assert.ok(expanded.has("project/warnings"));
});

test("empty folders remain independent tree nodes even with no files", async () => {
  const { buildFileTree } =
    await import("../../src/features/studentWork/utils/projectPaths.ts");
  const tree = buildFileTree([], ["empty", "nested/child"]);
  assert.deepEqual(
    tree.map(({ name }) => name),
    ["empty", "nested"],
  );
  assert.equal(tree[0].isFolder, true);
  assert.deepEqual(tree[0].children, []);
  assert.equal(tree[1].children[0].path, "nested/child");
  assert.deepEqual(buildFileTree([], []), []);
});

test("large trees preserve unique files, empty folders and sorted siblings", () => {
  const files = Array.from(
    { length: 3000 },
    (_, index) => `src/file-${index}.js`,
  );
  const tree = buildFileTree([...files, files[0]], ["empty", "src"]);
  assert.deepEqual(
    tree.map((node) => node.name),
    ["empty", "src"],
  );
  assert.equal(tree[0].children.length, 0);
  assert.equal(tree[1].children.length, files.length);
  assert.equal(tree[1].children[0].path, "src/file-0.js");
});
