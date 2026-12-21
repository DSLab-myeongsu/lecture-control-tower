import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mergeWorkFiles,
  requestWorkFile,
  completeWorkFile,
} from "../../src/features/studentWork/utils/workFileCache.ts";
const source = (file, content, truncated = false) => ({
  file,
  content,
  startLine: 1,
  totalLines: 1,
  truncated,
  contentVersion: content,
});
const snapshot = (id, sources = [], triggerFile = null, notebooks = []) => ({
  id,
  capturedAt: `2026-01-01T00:00:${id.padStart(2, "0")}.000Z`,
  trigger: "file_saved",
  triggerFile,
  activeFile: null,
  diagnostics: [],
  sources,
  notebooks,
  projectFiles: ["a.py", "b.py", "lab.ipynb"],
});
test("event merge retains other files, deduplicates paths and only changes the updated content", () => {
  const first = mergeWorkFiles(
    {},
    snapshot("01", [source("a.py", "A"), source("b.py", "B")]),
  );
  const second = mergeWorkFiles(first, snapshot("02", [source("a.py", "AA")]));
  assert.deepEqual(Object.keys(second).sort(), ["a.py", "b.py"]);
  assert.equal(second["b.py"], first["b.py"]);
  assert.equal(second["a.py"].source.content, "AA");
  const third = mergeWorkFiles(second, snapshot("03", [source("a.py", "AA")]));
  assert.equal(third["a.py"].source, second["a.py"].source);
  assert.equal(
    mergeWorkFiles(third, snapshot("01", [source("a.py", "A")])),
    third,
  );
});
test("full lookup is not replaced by a truncated preview and only changed files are refreshed", () => {
  let cache = mergeWorkFiles(
    {},
    snapshot("01", [source("a.py", "preview", true), source("b.py", "B")]),
  );
  cache = requestWorkFile(cache, "a.py", snapshot("01"));
  const request = cache["a.py"];
  cache = completeWorkFile(cache, request, {
    source: { ...source("a.py", "full"), contentVersion: "preview" },
  });
  assert.equal(cache["a.py"].full, true);
  assert.equal(requestWorkFile(cache, "a.py", snapshot("02")), cache);
  cache = mergeWorkFiles(
    cache,
    snapshot("02", [source("a.py", "preview", true)]),
  );
  assert.equal(cache["a.py"].refresh, false);
  assert.equal(cache["a.py"].source.content, "full");
  cache = mergeWorkFiles(
    cache,
    snapshot("03", [source("a.py", "changed", true)], "a.py"),
  );
  assert.equal(cache["a.py"].refresh, true);
  assert.equal(cache["b.py"].refresh, false);
  assert.equal(
    completeWorkFile(cache, request, { source: source("a.py", "stale") }),
    cache,
  );
  cache = completeWorkFile(cache, cache["a.py"], {
    source: source("a.py", "updated"),
  });
  assert.equal(cache["a.py"].source.content, "updated");
});
test("ordinary complete save replaces the changed full file without a second live read", () => {
  let cache = requestWorkFile({}, "a.py", snapshot("01"));
  cache = completeWorkFile(cache, cache["a.py"], {
    source: source("a.py", "old"),
  });
  cache = mergeWorkFiles(
    cache,
    snapshot("02", [source("a.py", "new")], "a.py"),
  );
  assert.equal(cache["a.py"].source.content, "new");
  assert.equal(cache["a.py"].full, true);
  assert.equal(cache["a.py"].refresh, false);
});
test("Notebook and text records share one path identity; a new view starts empty", () => {
  const notebook = {
    file: "lab.ipynb",
    totalCells: 1,
    cells: [],
    contentVersion: "one",
  };
  let cache = mergeWorkFiles({}, snapshot("01", [], null, [notebook]));
  cache = requestWorkFile(cache, "lab.ipynb", snapshot("01"));
  cache = completeWorkFile(cache, cache["lab.ipynb"], {
    notebook: { ...notebook, totalCells: 80 },
  });
  const changed = mergeWorkFiles(
    cache,
    snapshot("02", [], "lab.ipynb", [{ ...notebook, contentVersion: "two" }]),
  );
  assert.equal(changed["lab.ipynb"].notebook.totalCells, 80);
  assert.equal(changed["lab.ipynb"].refresh, true);
  assert.deepEqual(Object.keys(changed), ["lab.ipynb"]);
  assert.deepEqual(Object.keys(mergeWorkFiles({}, snapshot("03"))), []);
});
test("a save omitted by the preview limit refreshes only a previously requested file", () => {
  let cache = requestWorkFile({}, "a.py", snapshot("01"));
  cache = completeWorkFile(cache, cache["a.py"], {
    source: source("a.py", "old"),
  });
  cache = mergeWorkFiles(cache, snapshot("02", [], "a.py"));
  assert.equal(cache["a.py"].refresh, true);
  assert.equal(cache["a.py"].snapshotId, "02");
});

test("an event updates previously browsed changed files even when they are no longer active", () => {
  let cache = mergeWorkFiles(
    {},
    snapshot("01", [source("a.py", "A"), source("b.py", "B")]),
  );
  cache = requestWorkFile(cache, "b.py", snapshot("01"));
  cache = completeWorkFile(cache, cache["b.py"], {
    source: source("b.py", "B"),
  });
  const event = {
    ...snapshot("02"),
    changedFiles: [
      { file: "b.py", revision: 1 },
      { file: "uncollected.py", revision: 2 },
    ],
  };
  cache = mergeWorkFiles(cache, event);
  assert.equal(cache["a.py"].refresh, false);
  assert.equal(cache["b.py"].refresh, true);
  assert.equal(cache["uncollected.py"], undefined);
  cache = completeWorkFile(cache, cache["b.py"], {
    source: source("b.py", "new B"),
  });
  const next = mergeWorkFiles(cache, {
    ...event,
    id: "03",
    capturedAt: snapshot("03").capturedAt,
  });
  assert.equal(next["b.py"], cache["b.py"]);
  assert.equal(next["b.py"].refresh, false);
});

test("structure deletion removes only the affected path and descendants, including late full reads", () => {
  let cache = mergeWorkFiles(
    {},
    snapshot("01", [
      source("old/a.py", "A"),
      source("keep.py", "B"),
      source("old-other/b.py", "C"),
    ]),
  );
  cache = requestWorkFile(cache, "old/a.py", snapshot("01"));
  const pending = cache["old/a.py"];
  const next = mergeWorkFiles(cache, {
    ...snapshot("02", [source("new/a.py", "A"), source("old/a.py", "stale")]),
    trigger: "file_structure_changed",
    projectFiles: ["new/a.py", "keep.py", "old-other/b.py"],
    projectTruncated: true,
    removedPaths: ["old"],
  });
  assert.equal(next["old/a.py"], undefined);
  assert.equal(next["keep.py"], cache["keep.py"]);
  assert.equal(next["old-other/b.py"], cache["old-other/b.py"]);
  assert.equal(next["new/a.py"].source.content, "A");
  assert.equal(
    completeWorkFile(next, pending, { source: source("old/a.py", "stale") }),
    next,
  );
});

test("automatically collected changed file waits for a bounded preview, never requests full content", () => {
  const first = mergeWorkFiles(
    {},
    snapshot("01", [source("a.py", "old", true)]),
  );
  const changed = mergeWorkFiles(first, {
    ...snapshot("02"),
    changedFiles: [{ file: "a.py", revision: 1 }],
  });
  assert.equal(changed["a.py"].requested, false);
  assert.equal(changed["a.py"].refresh, false);
  assert.equal(changed["a.py"].stale, true);
  const updated = mergeWorkFiles(
    changed,
    snapshot("03", [source("a.py", "new", true)]),
  );
  assert.equal(updated["a.py"].source.content, "new");
  assert.equal(updated["a.py"].stale, false);
  assert.equal(updated["a.py"].full, false);
});

test("an older event cannot resurrect a deleted path; a newer recreation can", () => {
  const first = mergeWorkFiles(
    {},
    snapshot("01", [source("folder/a.py", "old")]),
  );
  const deleted = mergeWorkFiles(first, {
    ...snapshot("03"),
    removedPaths: ["folder"],
  });
  const delayed = mergeWorkFiles(
    deleted,
    snapshot("02", [source("folder/a.py", "old")]),
  );
  assert.equal(delayed["folder/a.py"], undefined);
  const recreated = mergeWorkFiles(
    delayed,
    snapshot("04", [source("folder/a.py", "new")]),
  );
  assert.equal(recreated["folder/a.py"].source.content, "new");
});

test("workspace change removes only paths whose root identity or prefix changed", () => {
  const root = (id, prefix) => ({ id, prefix });
  const first = {
    ...snapshot("01", [source("keep/a.py", "A"), source("old/a.py", "old")]),
    workspaceRoots: [root("keep", "keep"), root("old", "old")],
  };
  let cache = mergeWorkFiles({}, first);
  const changed = {
    ...snapshot("02", [source("new/a.py", "new")]),
    workspaceRoots: [root("keep", "keep"), root("new", "new")],
    projectTruncated: true, // 전체 탐색이 아닌 작업 공간 변경 이벤트
  };
  cache = mergeWorkFiles(cache, changed);
  assert.deepEqual(Object.keys(cache).sort(), ["keep/a.py", "new/a.py"]);
  assert.equal(cache["keep/a.py"].source.content, "A");
  const delayed = { ...first, id: "00", capturedAt: snapshot("00").capturedAt };
  assert.equal(mergeWorkFiles(cache, delayed), cache);
  cache = mergeWorkFiles(cache, { ...snapshot("03"), workspaceRoots: [] });
  assert.deepEqual(Object.keys(cache), []);
});

test("repeated removal notices preserve a newer recreation and older tree clicks do not conceal deletions", () => {
  const old = {
    ...snapshot("01", [source("a.py", "old")]),
    projectFiles: ["a.py"],
  };
  let cache = mergeWorkFiles({}, old);
  const partial = {
    ...snapshot("03"),
    projectFiles: ["a.py"],
    projectFileOrigins: { "a.py": "01" },
    projectFileObservedAt: { "a.py": old.capturedAt },
  };
  cache = requestWorkFile(cache, "a.py", partial);
  assert.equal(cache["a.py"].observedAt, old.capturedAt);
  const deletion = {
    ...snapshot("02"),
    projectFiles: [],
    removedPaths: ["a.py"],
    pathRemovals: [{ path: "a.py", removedAt: snapshot("02").capturedAt }],
  };
  cache = mergeWorkFiles(cache, deletion);
  assert.equal(cache["a.py"], undefined);
  const newer = snapshot("04", [source("a.py", "new")]);
  cache = mergeWorkFiles(cache, newer);
  cache = mergeWorkFiles(cache, {
    ...deletion,
    ...snapshot("05"),
    removedPaths: deletion.removedPaths,
    pathRemovals: deletion.pathRemovals,
  });
  assert.equal(cache["a.py"].source.content, "new");
});

test("only complete project scans reconcile a missed deletion of a previously listed file", () => {
  let cache = mergeWorkFiles(
    {},
    {
      ...snapshot("01", [source("a.py", "A"), source("b.py", "B")]),
      projectFiles: ["a.py", "b.py"],
    },
  );
  cache = mergeWorkFiles(cache, {
    ...snapshot("02"),
    projectTruncated: true,
    projectFiles: ["b.py"],
  });
  assert.ok(cache["a.py"]);
  cache = mergeWorkFiles(cache, {
    ...snapshot("03"),
    projectTruncated: false,
    projectFiles: ["b.py"],
  });
  assert.equal(cache["a.py"], undefined);
  cache = mergeWorkFiles(cache, {
    ...snapshot("02", [source("a.py", "A")]),
    projectTruncated: true,
    projectFiles: ["a.py"],
  });
  assert.equal(cache["a.py"], undefined);
  assert.ok(cache["b.py"]);
});

test("a complete scan blocks a delayed body for an unknown deleted path", () => {
  const latest = {
    ...snapshot("03"),
    projectFiles: ["keep.py"],
    projectTruncated: false,
  };
  const delayed = {
    ...snapshot("02", [source("deleted.py", "old")]),
    projectFiles: ["deleted.py"],
    projectTruncated: true,
  };
  const cache = mergeWorkFiles({}, latest);
  assert.equal(mergeWorkFiles(cache, delayed)["deleted.py"], undefined);
  assert.equal(
    requestWorkFile(cache, "deleted.py", delayed)["deleted.py"],
    undefined,
  );
  const recreated = mergeWorkFiles(cache, {
    ...delayed,
    id: "04",
    capturedAt: snapshot("04").capturedAt,
  });
  assert.equal(recreated["deleted.py"].source.content, "old");
});

test("a complete scan reconciles deleted files known only from their body or a direct read", () => {
  const partial = {
    ...snapshot("01", [source("body.py", "old")]),
    activeFile: "direct.py",
    projectFiles: [],
    projectTruncated: true,
  };
  let cache = mergeWorkFiles({}, partial);
  cache = requestWorkFile(cache, "direct.py", partial);
  const pending = cache["direct.py"];
  const complete = {
    ...snapshot("02"),
    projectTruncated: false,
    projectFiles: ["keep.py"],
  };
  cache = mergeWorkFiles(cache, complete);
  assert.deepEqual(Object.keys(cache), []);
  assert.equal(
    completeWorkFile(cache, pending, { source: source("direct.py", "old") }),
    cache,
  );
});

test("a failed notebook collection does not overwrite valid cells and can recover on the next event", () => {
  const notebook = {
    file: "lab.ipynb",
    totalCells: 1,
    contentVersion: "before",
    cells: [{ index: 0, document: { source: "before" } }],
  };
  let cache = mergeWorkFiles({}, snapshot("01", [], null, [notebook]));
  cache = mergeWorkFiles(
    cache,
    snapshot("02", [], "lab.ipynb", [
      {
        file: notebook.file,
        totalCells: 1,
        cells: [],
        collectionIncomplete: true,
      },
    ]),
  );
  assert.equal(cache[notebook.file].notebook, notebook);
  assert.equal(cache[notebook.file].stale, true);
  assert.equal(cache[notebook.file].refresh, false);
  const updated = {
    ...notebook,
    contentVersion: "after",
    cells: [],
    totalCells: 0,
  };
  cache = mergeWorkFiles(cache, snapshot("03", [], "lab.ipynb", [updated]));
  assert.equal(cache[notebook.file].notebook, updated);
  assert.equal(cache[notebook.file].stale, false);
});

test("a failed notebook preview keeps a requested full notebook and schedules a full retry", () => {
  const notebook = {
    file: "lab.ipynb",
    totalCells: 1,
    cells: [{ index: 0 }],
    contentVersion: "one",
  };
  let cache = requestWorkFile({}, notebook.file, snapshot("01"));
  cache = completeWorkFile(cache, cache[notebook.file], { notebook });
  cache = mergeWorkFiles(
    cache,
    snapshot("02", [], null, [
      {
        file: notebook.file,
        totalCells: 1,
        cells: [],
        collectionIncomplete: true,
      },
    ]),
  );
  assert.equal(cache[notebook.file].notebook, notebook);
  assert.equal(cache[notebook.file].refresh, true);
  assert.equal(cache[notebook.file].full, true);
});

test("open editor paths use the latest authorized snapshot even if project scanning was truncated", () => {
  const oldest = {
    ...snapshot("01"),
    projectFiles: ["tab.py"],
    projectTruncated: true,
  };
  let cache = mergeWorkFiles({}, oldest);
  const current = {
    ...snapshot("02"),
    projectFiles: ["tab.py"],
    projectFileOrigins: { "tab.py": "01" },
    projectFileObservedAt: { "tab.py": oldest.capturedAt },
    openEditorFiles: ["tab.py"],
    projectTruncated: true,
  };
  cache = requestWorkFile(cache, "tab.py", current);
  assert.equal(cache["tab.py"].snapshotId, "02");
});

test("a recreated collector can refresh a directly requested file even when its revision restarts at 1", () => {
  const firstGeneration = "collector-before-reconnect";
  const secondGeneration = "collector-after-reconnect";
  let cache = requestWorkFile({}, "b.py", snapshot("01"));
  cache = completeWorkFile(cache, cache["b.py"], {
    source: source("b.py", "before"),
  });
  cache = mergeWorkFiles(cache, {
    ...snapshot("02"),
    collectorGenerationId: firstGeneration,
    changedFiles: [{ file: "b.py", revision: 10 }],
  });
  cache = completeWorkFile(cache, cache["b.py"], {
    source: source("b.py", "latest before reconnect"),
  });

  const afterReconnect = {
    ...snapshot("04"),
    collectorGenerationId: secondGeneration,
    changedFiles: [{ file: "b.py", revision: 1 }],
  };
  cache = mergeWorkFiles(cache, afterReconnect);
  assert.equal(cache["b.py"].refresh, true);
  assert.equal(cache["b.py"].lastChangeCollectorId, secondGeneration);
  assert.equal(cache["b.py"].lastChangeRevision, 1);
  assert.equal(cache["b.py"].source.content, "latest before reconnect");
  const refreshed = completeWorkFile(cache, cache["b.py"], {
    source: source("b.py", "after reconnect"),
  });

  // 이전 수집기의 지연 전송 및 새 수집기의 중복 변경은 재조회하지 않는다.
  const late = mergeWorkFiles(refreshed, {
    ...snapshot("03"),
    collectorGenerationId: firstGeneration,
    changedFiles: [{ file: "b.py", revision: 11 }],
  });
  assert.equal(late["b.py"], refreshed["b.py"]);
  const duplicate = mergeWorkFiles(late, {
    ...snapshot("05"),
    collectorGenerationId: secondGeneration,
    changedFiles: afterReconnect.changedFiles,
  });
  assert.equal(duplicate["b.py"].refresh, false);
  assert.equal(duplicate["b.py"].source.content, "after reconnect");
});

test("a new collector marks an automatic preview stale without requesting an unlimited read", () => {
  let cache = mergeWorkFiles(
    {},
    {
      ...snapshot("01", [source("a.py", "initial", true)]),
      collectorGenerationId: "first",
      changedFiles: [{ file: "a.py", revision: 20 }],
    },
  );
  cache = mergeWorkFiles(cache, {
    ...snapshot("02"),
    collectorGenerationId: "second",
    changedFiles: [{ file: "a.py", revision: 1 }],
  });
  assert.equal(cache["a.py"].stale, true);
  assert.equal(cache["a.py"].refresh, false);
  assert.equal(cache["a.py"].requested, false);
  cache = mergeWorkFiles(cache, {
    ...snapshot("03", [source("a.py", "updated", true)]),
    collectorGenerationId: "second",
  });
  assert.equal(cache["a.py"].source.content, "updated");
  assert.equal(cache["a.py"].stale, false);
  assert.equal(cache["a.py"].lastChangeCollectorId, "second");
});
