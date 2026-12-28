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

test("initial recovery retains the complete tree across partial events and removes deleted paths", () => {
  const events = [
    snapshot(1, { projectFiles: ["keep.py", "gone.py"] }),
    snapshot(2, { projectTruncated: true, removedPaths: ["gone.py"] }),
    snapshot(3, { projectTruncated: true, projectFiles: ["new.py"] }),
  ];
  const current = events.reduce(mergeProjectSnapshot, undefined);
  assert.equal(current.id, "3");
  assert.deepEqual(current.projectFiles.sort(), ["keep.py", "new.py"]);
  assert.equal(current.projectFileOrigins["keep.py"], "1");
});

test("structure-free partial event retains project references and updates live data", () => {
  const previous = mergeProjectSnapshot(
    undefined,
    snapshot(1, { projectFiles: ["a.py"], projectFolders: ["src"] }),
  );
  const next = mergeProjectSnapshot(
    previous,
    snapshot(2, { projectTruncated: true }),
  );
  assert.equal(next.id, "2");
  assert.equal(next.projectFiles, previous.projectFiles);
  assert.equal(next.projectFileOrigins, previous.projectFileOrigins);
  assert.equal(next.projectFileObservedAt, previous.projectFileObservedAt);
});

test("acknowledged unchanged project retains paths and their origins", () => {
  const first = mergeProjectSnapshot(
    undefined,
    snapshot(1, {
      projectFiles: ["a.py"],
      projectFolders: ["folder"],
    }),
  );
  const next = mergeProjectSnapshot(
    first,
    snapshot(2, { projectUnchanged: true }),
  );
  assert.deepEqual(next.projectFiles, ["a.py"]);
  assert.deepEqual(next.projectFolders, ["folder"]);
  assert.equal(next.projectFileOrigins["a.py"], "1");
  assert.equal(next.id, "2");
});
