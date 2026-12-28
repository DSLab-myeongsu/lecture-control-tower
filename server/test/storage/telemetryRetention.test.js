import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  canPruneEmptyRunDirectory,
  planTelemetryPrune,
} from "../../scripts/prune-telemetry.mjs";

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

test("planTelemetryPrune discovers and plans pruning for two-level unified lecture run directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-prune-unified-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldRun =
    "2026-01-01T00-00-00-000Z_11111111-1111-4111-8111-111111111111";
  const newRun =
    "2026-01-20T00-00-00-000Z_22222222-2222-4222-8222-222222222222";
  for (const [runId, startedAt] of [
    [oldRun, "2026-01-01T00:00:00.000Z"],
    [newRun, "2026-01-20T00:00:00.000Z"],
  ]) {
    const dir = join(root, "AI Agent", runId, "telemetry");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "session.json"),
      JSON.stringify({ id: runId, startedAt }),
    );
  }
  const plan = await planTelemetryPrune(root, {
    nested: true,
    retentionDays: 7,
    now: Date.parse("2026-01-21T00:00:00.000Z"),
  });
  assert.deepEqual(
    plan.remove.map((r) => r.id),
    [join("AI Agent", oldRun)],
  );
  assert.deepEqual(plan.skipped, []);
});

test("planTelemetryPrune includes rotated runtime logs when includeRuntimeLogs is enabled", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-prune-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const oldRun =
    "2026-01-01T00-00-00-000Z_11111111-1111-4111-8111-111111111111";
  const newRun =
    "2026-01-20T00-00-00-000Z_22222222-2222-4222-8222-222222222222";
  for (const [runId, startedAt] of [
    [oldRun, "2026-01-01T00:00:00.000Z"],
    [newRun, "2026-01-20T00:00:00.000Z"],
  ]) {
    const runRoot = join(root, "AI Agent", runId);
    const dir = join(runRoot, "telemetry");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "session.json"),
      JSON.stringify({ id: runId, startedAt }),
    );
    await writeFile(join(runRoot, "runtime.jsonl"), "a".repeat(200));
    await writeFile(join(runRoot, "runtime.000001.jsonl"), "b".repeat(300));
    await writeFile(join(runRoot, "activity.jsonl"), "c".repeat(100));
  }
  const plan = await planTelemetryPrune(root, {
    nested: true,
    includeRuntimeLogs: true,
    retentionDays: 7,
    now: Date.parse("2026-01-21T00:00:00.000Z"),
  });
  assert.equal(plan.remove.length, 1);
  assert.equal(
    plan.remove[0].bytes,
    500 +
      Buffer.byteLength(
        JSON.stringify({ id: oldRun, startedAt: "2026-01-01T00:00:00.000Z" }),
      ),
  );
  assert.deepEqual(plan.remove[0].runtimeLogs.sort(), [
    "runtime.000001.jsonl",
    "runtime.jsonl",
  ]);
});

test("canPruneEmptyRunDirectory treats scoped run bootstrap metadata and 0-byte journals as removable, but preserves non-empty logs", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-prune-empty-run-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const emptyScopedRun = join(root, "empty-run");
  await mkdir(emptyScopedRun);
  for (const name of [
    "session.json",
    "help-session.json",
    "seat-layout.json",
    "session-revocations.json",
    "analysis-settings.json",
  ]) {
    await writeFile(join(emptyScopedRun, name), "{}");
  }
  await writeFile(join(emptyScopedRun, "activity.jsonl"), "");
  await writeFile(join(emptyScopedRun, "help-requests.jsonl"), "");
  assert.equal(await canPruneEmptyRunDirectory(emptyScopedRun), true);

  await writeFile(join(emptyScopedRun, "help-requests.jsonl"), '{"id":"1"}\n');
  assert.equal(await canPruneEmptyRunDirectory(emptyScopedRun), false);
});
