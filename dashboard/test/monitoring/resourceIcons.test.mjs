import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getFileIcon,
  getFolderIcon,
} from "../../src/features/studentWork/utils/resourceIcons.ts";
import { closeEditorTabs } from "../../src/features/studentWork/utils/editorTabs.ts";

test("file icons reflect language, notebook, images, configuration and special names", () => {
  assert.equal(getFileIcon("src/train.PY").label, "PY");
  assert.equal(getFileIcon("src\\App.tsx").label, "TSX");
  assert.equal(getFileIcon("lesson.ipynb").kind, "notebook");
  assert.equal(getFileIcon("photo.webp").kind, "image");
  assert.equal(getFileIcon("project/package.json").kind, "package");
  assert.equal(getFileIcon("package-lock.json").kind, "lock");
  assert.equal(getFileIcon(".env.local").kind, "settings");
  assert.equal(getFileIcon("Dockerfile").kind, "package");
  assert.equal(getFileIcon("file.unknown").kind, "file");
  assert.equal(getFileIcon("unexpected.constructor").kind, "file");
  assert.notEqual(
    getFileIcon("script.js").color,
    getFileIcon("script.ts").color,
  );
});

test("folder icons reflect common roles and preserve unknown folder fallback", () => {
  for (const [folder, kind] of [
    ["project/src", "source"],
    ["project/tests", "test"],
    ["project/.vscode", "config"],
    ["project/.github", "git"],
    ["project/assets", "assets"],
    ["project/docs", "docs"],
    ["project/dist", "build"],
    ["project/other", "folder"],
  ])
    assert.equal(getFolderIcon(folder).kind, kind);
});

test("closing all tabs clears selection and consumes the current diagnostic revision", () => {
  const tabs = ["a.py", "b.js", "c.json"];
  assert.deepEqual(closeEditorTabs(tabs, "b.js", 7), {
    remainingTabs: [],
    closedAll: true,
    manualSelection: { file: "", revision: 7 },
  });
  assert.deepEqual(tabs, ["a.py", "b.js", "c.json"]);
});

test("closing one tab preserves the others and changes selection only if needed", () => {
  assert.deepEqual(closeEditorTabs(["a.py", "b.js"], "b.js", 2, "a.py"), {
    remainingTabs: ["b.js"],
  });
  assert.deepEqual(closeEditorTabs(["a.py", "b.js"], "b.js", 2, "b.js"), {
    remainingTabs: ["a.py"],
    closedAll: false,
    manualSelection: { file: "a.py", revision: 2 },
  });
  assert.equal(closeEditorTabs(["a.py"], "a.py", 3, "a.py").closedAll, true);
});
