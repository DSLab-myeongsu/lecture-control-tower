import test from "node:test";
import assert from "node:assert/strict";
import { createVersionedFileCache } from "../../src/storage/versionedFileCache.js";

test("concurrent reads share one disk read and count cache bytes once", async () => {
  let reads = 0;
  const cache = createVersionedFileCache({
    maxBytes: 8,
    read: async (path) => {
      reads++;
      return Buffer.from(path);
    },
  });
  const results = await Promise.all(
    Array.from({ length: 20 }, () => cache.get("aaaa", "1")),
  );
  assert.equal(reads, 1);
  assert.ok(results.every((value) => value === results[0]));
  await cache.get("bbbb", "1");
  await cache.get("aaaa", "1");
  assert.equal(reads, 2);
  // 최근에 사용한 파일은 유지하고 오래된 파일을 교체한다.
  await cache.get("cccc", "1");
  await cache.get("aaaa", "1");
  assert.equal(reads, 3);
  await cache.get("bbbb", "1");
  assert.equal(reads, 4);
});

test("a superseded file read cannot overwrite the latest version", async () => {
  const completions = [];
  const cache = createVersionedFileCache({
    read: () => new Promise((resolve) => completions.push(resolve)),
  });
  const old = cache.get("index", "1");
  const current = cache.get("index", "2");
  await Promise.resolve();
  completions[1](Buffer.from("new"));
  assert.equal((await current).toString(), "new");
  completions[0](Buffer.from("old"));
  assert.equal((await old).toString(), "old");
  assert.equal((await cache.get("index", "2")).toString(), "new");
  assert.equal(completions.length, 2);
});

test("failed and oversized reads do not poison the cache", async () => {
  let reads = 0;
  const cache = createVersionedFileCache({
    maxBytes: 3,
    read: async () => {
      reads++;
      if (reads === 1) throw Error("temporary read error");
      return Buffer.from("large");
    },
  });
  await assert.rejects(cache.get("index", "1"), /temporary/);
  assert.equal((await cache.get("index", "1")).toString(), "large");
  assert.equal((await cache.get("index", "1")).toString(), "large");
  assert.equal(reads, 3);
});
