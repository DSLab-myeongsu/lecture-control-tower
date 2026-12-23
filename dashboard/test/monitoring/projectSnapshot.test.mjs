import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeProjectSnapshot } from "../../src/features/studentWork/utils/projectSnapshot.ts";

const snapshot = (second, fields = {}) => ({
  id: String(second),
  capturedAt: new Date(second * 1000).toISOString(),
  trigger: "file_structure_changed",
  sources: [],
  notebooks: [],
  diagnostics: [],
  projectFiles: [],
  projectFolders: [],
  ...fields,
});

test("late removal updates project tree even when a newer partial event owns the live panel", () => {
  let view = mergeProjectSnapshot(
    undefined,
    snapshot(1, {
      projectFiles: ["old/a.py", "keep.py"],
      projectFolders: ["old"],
    }),
  );
  view = mergeProjectSnapshot(
    view,
    snapshot(3, { projectTruncated: true, projectFiles: ["new.py"] }),
  );
  view = mergeProjectSnapshot(
    view,
    snapshot(2, {
      projectTruncated: true,
      removedPaths: ["old"],
      pathRemovals: [{ path: "old", removedAt: snapshot(2).capturedAt }],
    }),
  );
  assert.equal(view.id, "3");
  assert.deepEqual(view.projectFiles.sort(), ["keep.py", "new.py"]);
  assert.deepEqual(view.projectFolders, []);
  view = mergeProjectSnapshot(
    view,
    snapshot(1, {
      projectTruncated: true,
      projectFiles: ["old/a.py"],
      projectFolders: ["old"],
    }),
  );
  assert.ok(!view.projectFiles.includes("old/a.py"));
  view = mergeProjectSnapshot(
    view,
    snapshot(4, {
      projectTruncated: true,
      projectFiles: ["old/a.py"],
      projectFolders: ["old"],
    }),
  );
  assert.ok(view.projectFiles.includes("old/a.py"));
  assert.equal(view.projectFileOrigins["old/a.py"], "4");
});

test("complete scan establishes a boundary against delayed partial results", () => {
  let view = mergeProjectSnapshot(
    undefined,
    snapshot(3, { projectFiles: ["current.py"] }),
  );
  view = mergeProjectSnapshot(
    view,
    snapshot(2, { projectTruncated: true, projectFiles: ["deleted.py"] }),
  );
  assert.deepEqual(view.projectFiles, ["current.py"]);
});

test("partial workspace replacement keeps unchanged root paths without resurrecting old ones", () => {
  const keep = { id: "a", prefix: "keep" };
  const old = { id: "b", prefix: "old" };
  const replacement = { id: "c", prefix: "new" };
  const previous = snapshot(1, {
    workspaceRoots: [keep, old],
    projectFiles: ["keep/a.py", "old/a.py"],
  });
  let view = mergeProjectSnapshot(undefined, previous);
  view = mergeProjectSnapshot(
    view,
    snapshot(2, {
      workspaceRoots: [keep, replacement],
      projectTruncated: true,
      projectFiles: ["new/a.py"],
    }),
  );
  assert.deepEqual(view.projectFiles.sort(), ["keep/a.py", "new/a.py"]);
  assert.equal(mergeProjectSnapshot(view, previous), view);
  view = mergeProjectSnapshot(
    view,
    snapshot(3, { workspaceRoots: [], projectTruncated: true }),
  );
  assert.deepEqual(view.projectFiles, []);
});
