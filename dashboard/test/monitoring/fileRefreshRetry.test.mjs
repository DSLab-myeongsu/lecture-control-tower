import { test } from "node:test";
import assert from "node:assert/strict";
import {
  nextFileRefreshBatch,
  resetExhaustedFileRefreshFailures,
  nextFileRefreshFailure,
  nextFileRefreshTime,
} from "../../src/features/studentWork/utils/fileRefreshRetry.ts";

const nextFileRefresh = (cache, failures, now) =>
  nextFileRefreshBatch(cache, failures, now)[0];

test("failed full file reads back off, allow other pending files and retry the same version", () => {
  const first = {
    file: "a.py",
    snapshotId: "one",
    requested: true,
    refresh: true,
  };
  const second = {
    file: "b.py",
    snapshotId: "two",
    requested: true,
    refresh: true,
  };
  const failure = nextFileRefreshFailure(undefined, first.snapshotId, 100);
  const failures = { "a.py": failure };
  assert.equal(failure.retryAt, 1100);
  assert.equal(
    nextFileRefresh({ "a.py": first, "b.py": second }, failures, 500),
    second,
  );
  assert.equal(nextFileRefreshTime({ "a.py": first }, failures, 500), 1100);
  assert.equal(nextFileRefresh({ "a.py": first }, failures, 1100), first);
  let repeated = failure;
  for (let attempt = 0; attempt < 5; attempt++)
    repeated = nextFileRefreshFailure(repeated, "one", 2000);
  assert.equal(repeated.retryAt, 34000);
  for (let attempt = 0; attempt < 100; attempt++)
    repeated = nextFileRefreshFailure(repeated, "one", 2000);
  assert.equal(repeated.retryAt, 302000);
  assert.equal(
    nextFileRefresh({ "a.py": first }, { "a.py": repeated }, 302000),
    first,
  );
  assert.equal(
    nextFileRefresh({ "a.py": first }, { "a.py": repeated }, 62000),
    undefined,
  );
  const newVersion = { ...first, snapshotId: "new" };
  assert.equal(
    nextFileRefresh({ "a.py": newVersion }, { "a.py": repeated }, 2000),
    newVersion,
  );
  assert.equal(nextFileRefreshFailure(repeated, "new", 2000).attempts, 1);
});

test("full project reads use two slots and skip completed or delayed files", () => {
  const entries = Object.fromEntries(
    ["a", "b", "c", "d"].map((file) => [
      file,
      {
        file,
        snapshotId: "one",
        requested: true,
        refresh: true,
      },
    ]),
  );
  assert.deepEqual(
    nextFileRefreshBatch(entries, {}, 0).map((entry) => entry.file),
    ["a", "b"],
  );
  entries.a.refresh = false;
  assert.deepEqual(
    nextFileRefreshBatch(entries, {}, 0).map((entry) => entry.file),
    ["b", "c"],
  );
  const failures = { b: nextFileRefreshFailure(undefined, "one", 0) };
  assert.deepEqual(
    nextFileRefreshBatch(entries, failures, 0).map((entry) => entry.file),
    ["c", "d"],
  );
});

test("selected files precede background reads and exhausted failures recover on reconnect", () => {
  const cache = Object.fromEntries(
    ["a", "b", "c", "d"].map((file) => [
      file,
      {
        file,
        snapshotId: "one",
        requested: true,
        refresh: true,
      },
    ]),
  );
  const failures = {
    d: { snapshotId: "one", attempts: 6, retryAt: 32000 },
    c: { snapshotId: "one", attempts: 1, retryAt: 1000 },
  };
  assert.deepEqual(
    nextFileRefreshBatch(cache, failures, 0, ["d", "c", "b"]).map(
      (entry) => entry.file,
    ),
    ["b", "a"],
  );
  const recovered = resetExhaustedFileRefreshFailures(failures);
  assert.deepEqual(
    nextFileRefreshBatch(cache, recovered, 0, ["d", "c"]).map(
      (entry) => entry.file,
    ),
    ["d", "a"],
  );
});

test("background file retains a slot even with multiple priority files", () => {
  const cache = Object.fromEntries(
    ["a", "b", "c"].map((file) => [
      file,
      { file, snapshotId: "one", requested: true, refresh: true },
    ]),
  );
  assert.deepEqual(
    nextFileRefreshBatch(cache, {}, 0, ["a", "b"]).map((entry) => entry.file),
    ["a", "c"],
  );
});

test("permanent failures wait for a new version or explicit retry", () => {
  const entry = {
    file: "a",
    snapshotId: "one",
    previewVersion: "v1",
    requested: true,
    refresh: true,
  };
  const failure = nextFileRefreshFailure(undefined, "one", 0, true, "v1");
  const failures = { a: failure };
  assert.equal(nextFileRefresh({ a: entry }, failures, 100000), undefined);
  assert.equal(nextFileRefreshTime({ a: entry }, failures, 0), Infinity);
  assert.deepEqual(resetExhaustedFileRefreshFailures(failures), failures);
  const changed = { ...entry, previewVersion: "v2" };
  assert.equal(nextFileRefresh({ a: changed }, failures, 0), changed);
  assert.equal(nextFileRefresh({ a: entry }, {}, 0), entry);
});

test("priority changes preserve valid in-flight reads and replace outdated versions", () => {
  const cache = Object.fromEntries(
    ["a", "b", "c"].map((file) => [
      file,
      { file, snapshotId: "one", requested: true, refresh: true },
    ]),
  );
  const running = nextFileRefreshBatch(cache, {}, 0, ["a"]);
  assert.deepEqual(
    nextFileRefreshBatch(cache, {}, 0, ["c"], running).map(
      (entry) => entry.file,
    ),
    ["a", "b"],
  );
  const updated = { ...cache, a: { ...cache.a, snapshotId: "two" } };
  assert.deepEqual(
    nextFileRefreshBatch(updated, {}, 0, ["c"], running).map(
      (entry) => entry.file,
    ),
    ["b", "c"],
  );
});

test("a running priority read reserves the remaining slot for background work", () => {
  const cache = Object.fromEntries(
    ["a", "b", "c"].map((file) => [
      file,
      { file, snapshotId: "one", requested: true, refresh: true },
    ]),
  );
  assert.deepEqual(
    nextFileRefreshBatch(cache, {}, 0, ["b", "a"], [cache.a]).map(
      (entry) => entry.file,
    ),
    ["a", "c"],
  );
});
