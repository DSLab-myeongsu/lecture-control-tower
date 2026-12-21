import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  renameSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import {
  createTelemetryStore,
  applyTelemetrySummary,
} from "../../src/repositories/studentTelemetry.js";
import { createActivityLogStore } from "../../src/logging/activityLogs.js";
import { createAuthRateLimit } from "../../src/services/authRateLimit.js";
import { createAgentToolBroker } from "../../src/services/agentToolBroker.js";
import { createLectureServer } from "../../test-support/studentAuth.js";
import { makeClient } from "../../test-support/httpClient.js";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

test("telemetry revision supersedes wall clock and rejects delayed summaries", () => {
  const student = {};
  const summary = (revision, capturedAt, errors) => ({
    revision,
    capturedAt,
    summaryOnly: true,
    schemaVersion: 1,
    diagnostics: { counts: { errors } },
  });
  applyTelemetrySummary(student, summary(1, "2099-01-01T00:00:00Z", 1));
  assert.equal(
    applyTelemetrySummary(student, summary(2, "2026-01-01T00:00:00Z", 0))
      .changed,
    true,
  );
  assert.equal(
    applyTelemetrySummary(student, summary(1, "2099-01-01T00:00:00Z", 1))
      .changed,
    false,
  );
  assert.equal(student.telemetry.diagnostics.counts.errors, 0);
});

test("snapshot bodies and journal entries are isolated by session", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-session-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createTelemetryStore(root, { id: "run" }, { nested: true });
  const student = {
    seatId: "seat-1",
    seatNumber: 1,
    telemetrySessionId: randomUUID(),
  };
  const replacement = { ...student, telemetrySessionId: randomUUID() };
  const snapshot = {
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    trigger: "connected",
    hasError: false,
  };
  await store.recordWork(student, { ...snapshot, marker: "first" }, null);
  await store.recordWork(replacement, { ...snapshot, marker: "second" }, null);
  assert.equal(
    JSON.parse(await store.loadDashboardWork(student, snapshot.id)).marker,
    "first",
  );
  assert.equal(
    JSON.parse(await store.loadDashboardWork(replacement, snapshot.id)).marker,
    "second",
  );
  const rows = readFileSync(
    join(root, "run", "telemetry", "seat-1.jsonl"),
    "utf8",
  )
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].snapshotPath, rows[1].snapshotPath);
});

test("activity logs retry transient storage failures without duplicating records", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-log-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logs = createActivityLogStore(join(root, "activity.json"));
  const moved = logs.runDirectory + ".saved";
  renameSync(logs.runDirectory, moved);
  writeFileSync(logs.runDirectory, "blocked");
  const question = {
    id: randomUUID(),
    seatId: "online-1",
    seatNumber: 1,
    askedAt: new Date().toISOString(),
    text: "test",
  };
  logs.recordQuestion(question);
  rmSync(logs.runDirectory);
  renameSync(moved, logs.runDirectory);
  logs.flushPending();
  logs.recordQuestion(question);
  logs.flushPending();
  assert.equal(
    readFileSync(join(logs.runDirectory, "activity.jsonl"), "utf8")
      .trim()
      .split("\n").length,
    1,
  );
});

test("rate limits failed attempts by source", () => {
  const limiter = createAuthRateLimit({ maxFailures: 2 });
  limiter.fail("first");
  assert.equal(limiter.retryAfter("first"), 0);
  limiter.fail("first");
  assert.ok(limiter.retryAfter("first") > 0);
  assert.equal(limiter.retryAfter("other"), 0);
});

test("dashboard source job uses separate consent purpose", async () => {
  const broker = createAgentToolBroker();
  const student = {};
  const result = broker.invoke(
    student,
    "read_source_file",
    { file: "main.py" },
    () => true,
    { purpose: "dashboard" },
  );
  const job = broker.next(student);
  assert.equal(job.purpose, "dashboard");
  assert.equal(broker.allowsDashboardResult(student, job.id), true);
  broker.submit(student, job.id, { ok: true, data: { content: "print(1)" } });
  assert.equal((await result).data.content, "print(1)");
});

test("dashboard can fetch current listed source without external AI consent", async (t) => {
  const server = createLectureServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = makeClient(t, base);
  const student = { seatId: "seat-1", clientId: randomUUID() };
  assert.equal((await client.post("student/connect", student)).status, 200);
  const snapshotId = randomUUID();
  assert.equal(
    (
      await client.post("student/work:sync", {
        ...student,
        aiAnalysisAllowed: false,
        workSnapshots: [
          {
            id: snapshotId,
            dashboardVersion: 1,
            capturedAt: new Date().toISOString(),
            trigger: "connected",
            projectFiles: ["main.py"],
            sources: [],
          },
        ],
      })
    ).status,
    200,
  );
  const list = await (
    await fetch(base + "/api/dashboard/work-snapshots?view=list&seatId=seat-1")
  ).json();
  assert.equal(list.items[0].id, snapshotId);
  await client.post("student/heartbeat", {
    ...student,
    workSharingAllowed: true,
  });
  const query = new URLSearchParams({
    seatId: student.seatId,
    sessionId: list.sessionId,
    snapshotId,
    file: "main.py",
  });
  const pending = fetch(base + "/api/dashboard/live-source?" + query);
  let job;
  for (let attempt = 0; attempt < 30 && !job; attempt++) {
    await delay(20);
    const response = await client.post("student/heartbeat", {
      ...student,
      workSharingAllowed: true,
    });
    job = response.data.agentToolBatch?.[0];
  }
  assert.equal(job?.purpose, "dashboard");
  assert.equal(
    (
      await client.post("student/agent:result", {
        ...student,
        toolId: job.id,
        result: { ok: true, data: { file: "main.py", content: "print(1)" } },
      })
    ).status,
    200,
  );
  const response = await pending;
  assert.equal(response.status, 200);
  assert.equal((await response.json()).content, "print(1)");
  query.set("file", "outside.py");
  assert.equal(
    (await fetch(base + "/api/dashboard/live-source?" + query)).status,
    404,
  );
});
