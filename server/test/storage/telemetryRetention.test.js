import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { planTelemetryPrune } from "../../scripts/prune-telemetry.mjs";

test("retention plans old telemetry runs only, respects capacity and preserves newest run", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-retention-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function createRun(startedAt) {
    const id = startedAt.replace(/[:.]/g, "-") + "_" + randomUUID();
    const directory = join(root, id);
    await mkdir(directory);
    await writeFile(
      join(directory, "session.json"),
      JSON.stringify({ id, startedAt }),
    );
    await writeFile(join(directory, "data.json"), "x".repeat(1000));
    return id;
  }
  const oldest = await createRun("2026-01-01T00:00:00.000Z");
  const middle = await createRun("2026-01-20T00:00:00.000Z");
  const newest = await createRun("2026-02-01T00:00:00.000Z");
  await mkdir(join(root, "unrelated"));
  const agePlan = await planTelemetryPrune(root, {
    now: Date.parse("2026-02-02"),
    retentionDays: 20,
  });
  assert.deepEqual(
    agePlan.remove.map((run) => run.id),
    [oldest],
  );
  const quotaPlan = await planTelemetryPrune(root, { maxBytes: 1500 });
  assert.deepEqual(
    quotaPlan.remove.map((run) => run.id),
    [oldest, middle],
  );
  assert.ok(quotaPlan.quotaMet);
  assert.ok(!quotaPlan.remove.some((run) => run.id === newest));
  assert.equal((await readdir(root)).length, 4);
  assert.equal(
    (await planTelemetryPrune(root, { maxBytes: 1 })).quotaMet,
    false,
  );
});
