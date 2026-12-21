import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
import {
  createLectureServer,
  fetch,
  authHeaders,
  authenticatedRequest,
} from "../../test-support/studentAuth.js";
import { readWorkDetails } from "../../test-support/workSnapshots.js";
import { createSessionActions } from "../../src/services/sessionActions.js";
import { issueSession } from "../../src/services/studentAuth.js";
const summary = () => ({
  schemaVersion: 1,
  summaryOnly: true,
  capturedAt: new Date().toISOString(),
  environment: {},
  workspace: {},
  diagnostics: { counts: { errors: 1 } },
  execution: {},
  extensions: {},
});
const snapshot = () => ({
  dashboardVersion: 1,
  id: randomUUID(),
  capturedAt: new Date().toISOString(),
  trigger: "file_saved",
  execution: {},
});

test("extension packet: initial sync, summary and streamed Unicode snapshot persist and appear in dashboard", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-work-regression-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const logs = [];
  const server = createLectureServer({
    telemetryRoot: root,
    logger: (entry) => logs.push(entry),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const clientId = randomUUID();
  let runId;
  const post = async (action, extra = {}, raw) => {
    const requestId = randomUUID();
    const response = await fetch(`${base}/api/student/${action}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-LCT-Request-Id": requestId,
        ...authHeaders(action, { seatId: "seat-1", clientId }, runId),
      },
      body:
        raw ??
        JSON.stringify({
          id: randomUUID(),
          clientId,
          runId,
          body: { seatId: "seat-1", clientId, ...extra },
        }),
    });
    return { status: response.status, data: await response.json(), requestId };
  };
  const connected = await post("connect", { seatNumber: 1 });
  assert.equal(connected.status, 200);
  runId = connected.data.runId;
  assert.equal(
    (
      await post("work:sync", {
        acknowledgedPing: null,
        aiAnalysisAllowed: false,
      })
    ).status,
    200,
  );
  assert.equal((await post("work:sync", { telemetry: summary() })).status, 200);
  const content = "한글🙂\n".repeat(40000);
  const raw = {
    ...snapshot(),
    sources: [{ file: "test.py", content, startLine: 1 }],
  };
  const sent = await post("work:sync", {
    telemetry: summary(),
    workSnapshots: [raw],
  });
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.data.acknowledgedSnapshotIds, [raw.id]);
  const details = await readWorkDetails(
    `${base}/api/dashboard/work-snapshots?seatId=seat-1`,
  );
  assert.equal(details.items[0].sources[0].content, content);
  const journal = JSON.parse(
    await readFile(join(root, runId, "seat-1.json"), "utf8"),
  );
  assert.equal(journal[0].id, raw.id);
  for (const invalid of ["{", '{"padding":"' + "x".repeat(300000)]) {
    const failure = await post("work:sync", {}, invalid);
    assert.equal(failure.status, 400);
    assert.equal(failure.data.code, "INVALID_JSON");
    assert.ok(
      logs.some(
        (entry) =>
          entry.event === "http_action_failed" &&
          entry.clientRequestId === failure.requestId &&
          entry.stage,
      ),
    );
  }
  const invalidEnvelope = await post("work:sync", {}, "{}");
  assert.equal(invalidEnvelope.status, 400);
  assert.equal(invalidEnvelope.data.code, "INVALID_REQUEST_ENVELOPE");
  assert.equal((await post("work:sync")).status, 200);
});

test("unexpected storage Error without a code is HTTP 500, not an invalid client request", async () => {
  const student = { seatId: "seat-1", clientId: randomUUID() };
  const logs = [];
  let fail = true;
  const handle = createSessionActions({
    students: new Map([[student.seatId, student]]),
    seatLayout: { numberFor: () => 1 },
    helpRequests: { activeFor: () => null, requestForSnapshot: () => null },
    telemetryStore: {
      async recordWork() {
        if (fail) throw new Error("internal failure");
      },
    },
    notify() {},
    log: (...args) => logs.push(args),
  });
  const raw = snapshot();
  const request = {
    role: "student",
    action: "work:sync",
    token: issueSession(student, randomUUID()),
    body: { ...student, workSnapshots: [raw] },
    normalizedWork: true,
  };
  const failure = await handle(request);
  assert.equal(failure.status, 500);
  assert.equal(failure.data.code, "SNAPSHOT_WRITE_FAILED");
  assert.equal(
    logs.find((entry) => entry[1] === "request_failed")[2].stage,
    "persist_snapshot",
  );
  assert.equal(student.seenWorkIds.has(raw.id), false);
  fail = false;
  assert.deepEqual((await handle(request)).data.acknowledgedSnapshotIds, [
    raw.id,
  ]);
});

test("Ctrl+F5 snapshot without debugger execution data is accepted and invalid trigger is explained", async (t) => {
  const server = createLectureServer({});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const clientId = randomUUID();
  const post = async (action, extra) =>
    (
      await fetch(`${base}/api/student/${action}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: randomUUID(),
          clientId,
          body: { seatId: "seat-1", clientId, ...extra },
        }),
      })
    ).json();
  await post("connect", { seatNumber: 1 });
  const raw = {
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: new Date().toISOString(),
    trigger: "file_saved",
    sources: [{ file: "tmp.py", content: "print(42)", startLine: 1 }],
  };
  const bad = { ...raw, id: randomUUID(), trigger: "invalid" };
  const result = await post("work:sync", { workSnapshots: [raw, bad] });
  assert.deepEqual(result.acknowledgedSnapshotIds, [raw.id]);
  assert.deepEqual(result.rejectedSnapshots, [
    { id: bad.id, code: "INVALID_SNAPSHOT", reason: "invalid trigger" },
  ]);
  const data = await readWorkDetails(
    `${base}/api/dashboard/work-snapshots?seatId=seat-1`,
  );
  assert.equal(data.items[0].sources[0].content, "print(42)");
  assert.equal(data.items[0].execution, undefined);
});

test("server dev command does not restart a live lecture on source file saves", () => {
  const { scripts } = JSON.parse(requireFile("package.json"));
  assert.equal(scripts.dev, scripts.start);
  assert.ok(!scripts.dev.includes("--watch"));
});

function requireFile(relativePath) {
  return readFileSync(
    new URL(`../../${relativePath}`, import.meta.url),
    "utf8",
  );
}

test("real LCT source files survive extension schema, disk queue, upload, journal, SSE notification and dashboard list and detail", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-project-regression-"));
  const {
    createSnapshotQueue,
  } = require("../../../student-extension/src/network/snapshotQueue.js");
  const {
    requestJson,
  } = require("../../../student-extension/src/network/httpClient.js");
  const queue = await createSnapshotQueue(join(root, "queue"));
  const workspace = fileURLToPath(new URL("../../../", import.meta.url));
  const projectSources = [];

  for (const folder of [
    "server/src",
    "student-extension/src",
    "dashboard/src",
  ]) {
    for (const entry of await readdir(join(workspace, folder), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (
        !entry.isFile() ||
        !/\.(?:js|cjs|ts|tsx|css|py|html)$/.test(entry.name)
      )
        continue;
      const path = join(entry.parentPath, entry.name);
      projectSources.push({
        file: relative(workspace, path).replaceAll("\\", "/"),
        ...(entry.name === "App.tsx"
          ? {
              content: (await readFile(path, "utf8")).slice(0, 24000),
              startLine: 1,
            }
          : {}),
      });
    }
  }
  const raw = {
    ...snapshot(),
    dashboardVersion: 1,
    triggerFile: "dashboard/src/App.tsx",
    projectFiles: projectSources.map((source) => source.file),
    sources: projectSources.filter(
      (source) => typeof source.content === "string",
    ),
    collectionStatus: "completed",
  };
  await queue.enqueue(raw);
  const server = createLectureServer({
    telemetryRoot: join(root, "telemetry"),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const clientId = randomUUID();
  const post = async (action, extra) =>
    authenticatedRequest(requestJson, `${base}/api/student/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: randomUUID(),
        clientId,
        body: { seatId: "seat-1", clientId, ...extra },
      }),
    });
  assert.equal((await post("connect", { seatNumber: 1 })).status, 200);
  const stream = await fetch(
    `${base}/api/dashboard/events?clientId=${randomUUID()}`,
    { signal: AbortSignal.timeout(10000) },
  );
  const reader = stream.body.getReader();
  t.after(() => reader.cancel().catch(() => {}));
  const uploaded = await post("work:sync", {
    workSnapshots: await queue.pending(),
  });
  assert.equal(uploaded.status, 200);
  const result = await uploaded.json();
  assert.deepEqual(result.acknowledgedSnapshotIds, [raw.id]);
  await queue.acknowledge(result.acknowledgedSnapshotIds);
  assert.deepEqual(await queue.pending(), []);
  let events = "";
  while (!events.includes("event: work:changed")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    events += Buffer.from(chunk.value).toString("utf8");
  }
  assert.match(events, /event: work:changed/);
  await reader.cancel();
  const data = await readWorkDetails(
    `${base}/api/dashboard/work-snapshots?seatId=seat-1`,
  );
  assert.equal(data.items[0].id, raw.id);
  assert.equal(
    data.items[0].sources.find(
      (source) => source.file === "dashboard/src/App.tsx",
    ).content,
    projectSources.find((source) => source.file === "dashboard/src/App.tsx")
      .content,
  );
  assert.equal(data.items[0].sources.length, 1);
  assert.ok(data.items[0].projectFiles.length > 30);
  assert.equal(data.items[0].analysis, undefined);
});

test("failed audit append is repaired on retry without duplicate or rewritten snapshot body", async (t) => {
  const { createTelemetryStore } =
    await import("../../src/repositories/studentTelemetry.js");
  const { mkdir, stat } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "lct-audit-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const run = { id: randomUUID() };
  const store = createTelemetryStore(root, run);
  const student = {
    seatId: "seat-1",
    seatNumber: 1,
    telemetrySessionId: randomUUID(),
  };
  const payload = {
    ...snapshot(),
    sources: [{ file: "main.py", content: "print(42)" }],
  };
  const auditPath = join(root, run.id, "seat-1.json");

  await mkdir(auditPath);
  await assert.rejects(store.recordWork(student, payload, null));
  const snapshotRoot = join(root, run.id, "snapshots");
  const [filename] = await readdir(snapshotRoot);
  const bodyPath = join(snapshotRoot, filename);
  const originalBytes = await readFile(bodyPath);
  const originalStat = await stat(bodyPath);
  await rm(auditPath, { recursive: true });
  await store.recordWork(student, payload, null);
  await store.recordWork(student, payload, null);
  const records = JSON.parse(await readFile(auditPath, "utf8"));
  assert.equal(records.length, 1);
  assert.equal(records[0].id, payload.id);
  assert.equal(records[0].sources, undefined);
  assert.equal(records[0].snapshotPath, "snapshots/" + filename);
  assert.deepEqual(await readFile(bodyPath), originalBytes);
  assert.equal((await stat(bodyPath)).mtimeMs, originalStat.mtimeMs);
  assert.deepEqual(
    await store.loadDashboardWork(student, payload.id),
    originalBytes,
  );
  assert.deepEqual(await readdir(snapshotRoot), [filename]);
});
