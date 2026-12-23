import { test } from "node:test";
import assert from "node:assert/strict";
import {
  nextFileRefresh,
  nextFileRefreshFailure,
  nextFileRefreshTime,
} from "../../src/features/studentWork/utils/fileRefreshRetry.ts";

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
  assert.equal(repeated.retryAt, Infinity);
  const newVersion = { ...first, snapshotId: "new" };
  assert.equal(
    nextFileRefresh({ "a.py": newVersion }, { "a.py": repeated }, 2000),
    newVersion,
  );
  assert.equal(nextFileRefreshFailure(repeated, "new", 2000).attempts, 1);
});
