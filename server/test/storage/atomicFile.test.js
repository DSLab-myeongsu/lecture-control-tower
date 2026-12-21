import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { writeAtomicJson } from "../../src/storage/atomicFile.js";

test("atomic settings replace complete JSON values and clean temporary files", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-atomic-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "settings.json");
  writeAtomicJson(path, { value: 1 });
  writeAtomicJson(path, { value: 2 });
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { value: 2 });
  assert.deepEqual(readdirSync(root), ["settings.json"]);
  const blocked = join(root, "blocked");
  mkdirSync(blocked);
  assert.throws(() => writeAtomicJson(blocked, { value: 3 }));
  assert.deepEqual(readdirSync(root).sort(), ["blocked", "settings.json"]);
});
