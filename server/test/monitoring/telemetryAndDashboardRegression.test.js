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
            projectTruncated: true,
            openEditorFiles: ["other.py"],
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
  async function readListedFile(file, full = false) {
    query.set("file", file);
    if (full) query.set("offset", "0");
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
    assert.equal(job.args.file, file);
    assert.equal(job.args.dashboardOffset, full ? 0 : undefined);
    const data = { file, content: "print(1)" };
    if (full)
      Object.assign(data, {
        format: "text",
        version: "a".repeat(64),
        contentVersion: "a".repeat(64),
        offset: 0,
        nextOffset: null,
      });
    assert.equal(
      (
        await client.post("student/agent:result", {
          ...student,
          toolId: job.id,
          result: { ok: true, data },
        })
      ).status,
      200,
    );
    const response = await pending;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).content, "print(1)");
  }
  await readListedFile("main.py");
  await readListedFile("other.py", true);
  query.set("file", "outside.py");
  assert.equal(
    (await fetch(base + "/api/dashboard/live-source?" + query)).status,
    404,
  );
});

test("full file chunk arguments are dashboard-only and subsequent chunks bind to the requested version", async (t) => {
  const broker = createAgentToolBroker();
  const isolatedStudent = {};
  const fullArgs = { file: "lab.ipynb", dashboardOffset: 0 };
  await assert.rejects(
    broker.invoke(isolatedStudent, "read_source_file", fullArgs, () => true),
  );
  await assert.rejects(
    broker.invoke(
      isolatedStudent,
      "read_source_file",
      { file: "lab.ipynb", dashboardOffset: 10 },
      () => true,
      { purpose: "dashboard" },
    ),
  );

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
            projectFiles: ["lab.ipynb"],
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
  const query = new URLSearchParams({
    seatId: student.seatId,
    sessionId: list.sessionId,
    snapshotId,
    file: "lab.ipynb",
    offset: "0",
  });
  await client.post("student/heartbeat", {
    ...student,
    workSharingAllowed: true,
  });
  const version = "a".repeat(64);
  async function requestChunk(expectedOffset, data, nextOffset) {
    const pending = fetch(base + "/api/dashboard/live-source?" + query);
    let job;
    for (let attempt = 0; attempt < 60 && !job; attempt++) {
      await delay(20);
      const response = await client.post("student/heartbeat", {
        ...student,
        workSharingAllowed: true,
      });
      job = response.data.agentToolBatch?.[0];
    }
    assert.equal(job?.purpose, "dashboard");
    assert.equal(job.args.dashboardOffset, expectedOffset);
    assert.equal(
      job.args.dashboardVersion,
      expectedOffset ? version : undefined,
    );
    assert.equal(
      (
        await client.post("student/agent:result", {
          ...student,
          toolId: job.id,
          result: {
            ok: true,
            data: {
              file: "lab.ipynb",
              format: "text",
              version,
              contentVersion: version,
              offset: expectedOffset,
              nextOffset,
              content: data,
            },
          },
        })
      ).status,
      200,
    );
    const response = await pending;
    assert.equal(response.status, 200);
    return (await response.json()).content;
  }
  const first = await requestChunk(0, "abc", 3);
  query.set("offset", "3");
  query.set("version", version);
  const second = await requestChunk(3, "def", null);
  assert.equal(first + second, "abcdef");
  query.set("sessionId", randomUUID());
  assert.equal(
    (await fetch(base + "/api/dashboard/live-source?" + query)).status,
    409,
  );
});

test("sync cursor retains every accepted event independently of the recent history and authorizes prior file origins", async (t) => {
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
  const workspaceRoots = [{ id: "a".repeat(64), prefix: "" }];
  const start = Date.now();
  const events = Array.from({ length: 35 }, (_, index) => ({
    id: randomUUID(),
    dashboardVersion: 1,
    capturedAt: new Date(start + index).toISOString(),
    trigger: "file_saved",
    workspaceRoots,
    projectFiles: index === 0 ? ["old.py"] : [],
    projectTruncated: index !== 0,
  }));
  const upload = (workSnapshots) =>
    client.post("student/work:sync", { ...student, workSnapshots });
  const listUrl =
    base + "/api/dashboard/work-snapshots?view=list&seatId=seat-1";
  assert.equal((await upload([events[0]])).status, 200);
  const initial = await (await fetch(listUrl)).json();
  assert.equal(initial.syncCursor, 1);
  for (let index = 1; index < events.length; index += 2)
    assert.equal((await upload(events.slice(index, index + 2))).status, 200);

  let listResponse = await fetch(listUrl);
  const list = await listResponse.json();
  assert.equal(list.items.length, 20);
  assert.equal(list.syncCursor, 35);
  const etag = listResponse.headers.get("etag");
  // 늦은 일반 이벤트는 최근 20건에 진입하지 않더라도 동기화 ETag를 변경한다.
  const delayed = {
    ...events[0],
    id: randomUUID(),
    capturedAt: new Date(start - 1).toISOString(),
  };
  assert.equal((await upload([delayed])).status, 200);
  listResponse = await fetch(listUrl, { headers: { "If-None-Match": etag } });
  assert.equal(listResponse.status, 200);
  const afterDelayed = await listResponse.json();
  assert.deepEqual(afterDelayed.items, list.items);
  assert.equal(afterDelayed.syncCursor, 36);
  assert.equal((await upload([events[0], delayed])).status, 200);
  assert.equal((await (await fetch(listUrl)).json()).syncCursor, 36);

  const syncUrl = (after) =>
    base +
    "/api/dashboard/work-snapshots?" +
    new URLSearchParams({
      seatId: student.seatId,
      sessionId: list.sessionId,
      view: "sync",
      after: String(after),
    });
  const firstPage = await (await fetch(syncUrl(1))).json();
  assert.equal(firstPage.items.length, 32);
  const secondPage = await (await fetch(syncUrl(firstPage.nextCursor))).json();
  assert.equal(secondPage.nextCursor, 36);
  assert.deepEqual(
    [...firstPage.items, ...secondPage.items].map(({ id }) => id),
    [...events.slice(1), delayed].map(({ id }) => id),
  );

  const detailsQuery = new URLSearchParams({
    seatId: student.seatId,
    sessionId: list.sessionId,
    view: "detail",
    snapshotId: events[0].id,
  });
  assert.equal(
    (await fetch(base + "/api/dashboard/work-snapshots?" + detailsQuery))
      .status,
    404,
  );
  detailsQuery.set("view", "sync-detail");
  const original = await (
    await fetch(base + "/api/dashboard/work-snapshots?" + detailsQuery)
  ).json();
  assert.deepEqual(original.projectFiles, ["old.py"]);
  assert.deepEqual(original.workspaceRoots, workspaceRoots);

  await client.post("student/heartbeat", {
    ...student,
    workSharingAllowed: true,
  });
  const sourceQuery = new URLSearchParams({
    seatId: student.seatId,
    sessionId: list.sessionId,
    snapshotId: events[0].id,
    file: "old.py",
    offset: "0",
  });
  const pending = fetch(base + "/api/dashboard/live-source?" + sourceQuery);
  let job;
  for (let attempt = 0; attempt < 60 && !job; attempt++) {
    await delay(20);
    const heartbeat = await client.post("student/heartbeat", {
      ...student,
      workSharingAllowed: true,
    });
    job = heartbeat.data.agentToolBatch?.[0];
  }
  assert.equal(job?.purpose, "dashboard");
  assert.equal(job.args.dashboardWorkspaceRoot, workspaceRoots[0].id);
  await client.post("student/agent:result", {
    ...student,
    toolId: job.id,
    result: { ok: true, data: { file: "old.py", content: "old" } },
  });
  assert.equal((await pending).status, 200);

  // 동일 상대 경로라도 다른 작업 공간에 대한 이전 조회 근거는 재사용하지 않는다.
  const replacement = {
    ...events.at(-1),
    id: randomUUID(),
    capturedAt: new Date(start + 100).toISOString(),
    workspaceRoots: [{ id: "b".repeat(64), prefix: "" }],
  };
  assert.equal((await upload([replacement])).status, 200);
  assert.equal(
    (await fetch(base + "/api/dashboard/live-source?" + sourceQuery)).status,
    409,
  );
});
