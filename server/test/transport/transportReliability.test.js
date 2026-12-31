import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLectureServer,
  fetch,
  authHeaders,
} from "../../test-support/studentAuth.js";
import { readWorkDetails } from "../../test-support/workSnapshots.js";
import { appendJsonRecordAsync } from "../../src/logging/jsonJournal.js";

async function setup(t, options = {}) {
  const server = createLectureServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const clientId = randomUUID();
  async function post(
    role,
    action,
    body,
    identity = role === "student" ? body.clientId : clientId,
  ) {
    const response = await fetch(`${base}/api/${role}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: randomUUID(), clientId: identity, body }),
    });
    return {
      status: response.status,
      data: await response.json(),
      retryAfter: response.headers.get("Retry-After"),
    };
  }
  return { base, post, clientId };
}

const snapshot = () => ({
  dashboardVersion: 1,
  id: randomUUID(),
  capturedAt: new Date().toISOString(),
  trigger: "file_saved",
  execution: {},
});

test("large uploads reject excess concurrency while heartbeat remains responsive", async (t) => {
  const { base, post, clientId } = await setup(t, { maxConcurrentUploads: 2 });
  const student = { seatId: "seat-1", clientId };
  assert.equal((await post("student", "connect", student)).status, 200);
  const secondStudent = { seatId: "seat-2", clientId: randomUUID() };
  const thirdStudent = { seatId: "seat-3", clientId: randomUUID() };
  await post("student", "connect", secondStudent);
  await post("student", "connect", thirdStudent);
  const openUpload = (uploader) =>
    new Promise((resolve) => {
      const upload = request(`${base}/api/student/work:sync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": 1000,
          ...authHeaders("work:sync", uploader),
        },
      });
      upload.on("error", () => {});
      t.after(() => upload.destroy());
      upload.write("{", () => resolve(upload));
    });
  const first = await openUpload(student);
  const second = await openUpload(secondStudent);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const excess = await post("student", "work:sync", thirdStudent);
  assert.equal(excess.status, 429);
  assert.equal(excess.retryAfter, "2");
  assert.equal((await post("student", "heartbeat", student)).status, 200);
  first.destroy();
  second.destroy();
  let recovered = false;
  for (let attempt = 0; attempt < 20; attempt++) {
    if ((await post("student", "work:sync", student)).status === 200) {
      recovered = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(recovered, true);
});

test("oversized Content-Length returns 413 without buffering payload", async (t) => {
  const { base, post, clientId } = await setup(t);
  const student = { seatId: "seat-1", clientId };
  await post("student", "connect", student);
  const status = await new Promise((resolve, reject) => {
    const upload = request(
      `${base}/api/student/work:sync`,
      {
        method: "POST",
        headers: {
          "Content-Length": 64 * 1024 * 1024 + 1,
          ...authHeaders("work:sync", student),
        },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    upload.on("error", reject);
    upload.flushHeaders();
    t.after(() => upload.destroy());
  });
  assert.equal(status, 413);
});

test("JSON journal appends serialize concurrent writes without losing records", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-journal-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "records.json");
  await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      appendJsonRecordAsync(path, { index }),
    ),
  );
  assert.deepEqual(
    JSON.parse(await readFile(path, "utf8")).map((item) => item.index),
    [0, 1, 2, 3, 4],
  );
});

test("legacy snapshot queries are rejected; list changes ETag without returning bodies", async (t) => {
  const { base, post, clientId } = await setup(t);
  const student = { seatId: "seat-1", clientId };
  await post("student", "connect", student);
  const first = snapshot();
  const second = {
    ...snapshot(),
    capturedAt: new Date(Date.parse(first.capturedAt) + 1).toISOString(),
  };
  await post("student", "work:sync", { ...student, workSnapshots: [first] });
  const url = `${base}/api/dashboard/work-snapshots?seatId=seat-1`;
  assert.equal((await fetch(url)).status, 400);
  assert.equal((await fetch(`${url}&delta=1`)).status, 400);
  assert.equal((await fetch(`${url}&view=list&delta=1`)).status, 400);
  const initialResponse = await fetch(`${url}&view=list`);
  const initial = await initialResponse.json();
  await post("student", "work:sync", { ...student, workSnapshots: [second] });
  const updated = await fetch(`${url}&view=list`, {
    headers: { "If-None-Match": initialResponse.headers.get("ETag") },
  });
  assert.equal(updated.status, 200);
  const list = await updated.json();
  assert.deepEqual(
    list.items.map((item) => item.id),
    [second.id, first.id],
  );
  assert.ok(list.items.every((item) => item.sources === undefined));
  await post("student", "disconnect", student);
  await post("student", "connect", student);
  const reset = await (await fetch(`${url}&view=list`)).json();
  assert.notEqual(reset.sessionId, initial.sessionId);
  assert.deepEqual(reset.items, []);
});

test(
  "screen stream receives frames separately from control events",
  { timeout: 5000 },
  async (t) => {
    const { base, post, clientId } = await setup(t);
    const { default: WebSocket } = await import("ws");
    const socket = new WebSocket(
      base.replace("http:", "ws:") + "/api/dashboard/socket",
    );
    t.after(() => socket.terminate());
    const events = [];
    socket.on("message", (bytes) => events.push(JSON.parse(bytes)));
    await once(socket, "open");
    const student = { seatId: "online-1", clientId };
    // 대시보드 화면 공유 구독 프로토콜에 맞춰 대상 좌석을 구독한다.
    socket.send(
      JSON.stringify({ event: "screen:subscribe", seatId: student.seatId }),
    );
    await post("student", "connect", student);
    const share = await post("student", "screen-share/start", student);
    const frame = Buffer.from([255, 216, 255, 217]).toString("base64");
    assert.equal(
      (
        await post("student", "screen-share/frame", {
          ...student,
          shareId: share.data.shareId,
          frame,
        })
      ).status,
      200,
    );
    for (
      let retry = 0;
      retry < 100 &&
      !events.some((event) => event.event === "screen:frame-available");
      retry++
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(events.some((event) => event.event === "screen:frame-available"));
    assert.ok(!events.some((event) => event.event === "screen:frame"));
    const screen = await (
      await fetch(`${base}/api/dashboard/screen-frame?seatId=${student.seatId}`)
    ).json();
    assert.equal(screen.frame, frame);
    await post("student", "screen-share/stop", {
      ...student,
      shareId: share.data.shareId,
    });
    socket.terminate();
  },
);

test(
  "chunk uploads resume from acknowledged offset and isolate replacement sessions",
  { timeout: 30000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "lct-chunk-test-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { base, post, clientId } = await setup(t, { telemetryRoot: root });
    const student = { seatId: "seat-1", clientId };
    const connection = await post("student", "connect", student);
    const raw = {
      ...snapshot(),
      sources: [
        {
          file: "example.py",
          content: "x".repeat(5 * 1024 * 1024),
          startLine: 1,
        },
      ],
    };
    const payload = Buffer.from(JSON.stringify(raw));
    const chunkBytes = 4 * 1024 * 1024;
    const sendChunk = (offset) =>
      post("student", "work:chunk", {
        ...student,
        uploadId: raw.id,
        totalBytes: payload.length,
        offset,
        data: payload.subarray(offset, offset + chunkBytes).toString("base64"),
      });
    assert.equal((await sendChunk(chunkBytes)).status, 410);
    assert.equal((await sendChunk(0)).data.receivedBytes, chunkBytes);
    assert.equal((await sendChunk(0)).data.receivedBytes, chunkBytes);
    assert.equal(
      (await post("student", "work:sync", { ...student, uploadId: raw.id }))
        .status,
      410,
    );
    assert.equal(
      (await sendChunk(chunkBytes)).data.receivedBytes,
      payload.length,
    );
    assert.deepEqual(
      (await post("student", "work:sync", { ...student, uploadId: raw.id }))
        .data.acknowledgedSnapshotIds,
      [raw.id],
    );
    const details = await readWorkDetails(
      `${base}/api/dashboard/work-snapshots?seatId=seat-1`,
    );
    assert.equal(details.items[0].sources[0].content.length, 1024 * 1024);
    assert.equal(details.items[0].sources[0].truncated, true);
    await post("student", "disconnect", student);
    const replacement = { ...student, clientId: randomUUID() };
    await post("student", "connect", replacement, replacement.clientId);
    assert.deepEqual(
      (
        await post(
          "student",
          "work:sync",
          { ...replacement, workSnapshots: [raw] },
          replacement.clientId,
        )
      ).data.acknowledgedSnapshotIds,
      [raw.id],
    );
    const journal = JSON.parse(
      await readFile(join(root, connection.data.runId, "seat-1.json"), "utf8"),
    );
    const records = journal.filter(
      (item) => item.type === "work_snapshot" && item.id === raw.id,
    );
    assert.equal(records.length, 2);
    assert.notEqual(records[0].studentSessionId, records[1].studentSessionId);
    assert.notEqual(records[0].snapshotPath, records[1].snapshotPath);
    assert.equal(records[0].sources, undefined);
    const persisted = JSON.parse(
      await readFile(
        join(root, connection.data.runId, records[0].snapshotPath),
        "utf8",
      ),
    );
    assert.equal(persisted.sources[0].content.length, 1024 * 1024);
  },
);

test(
  "snapshot larger than the legacy 64 MiB request limit is transported in chunks and projected to the bounded dashboard schema",
  { timeout: 90000 },
  async (t) => {
    const { base, post, clientId } = await setup(t);
    const student = { seatId: "seat-1", clientId };
    await post("student", "connect", student);
    const content = "x".repeat(65 * 1024 * 1024);
    const raw = {
      ...snapshot(),
      sources: [{ file: "large.py", content, startLine: 1 }],
    };
    const payload = Buffer.from(JSON.stringify(raw));
    const chunkBytes = 4 * 1024 * 1024;
    for (let offset = 0; offset < payload.length; offset += chunkBytes) {
      const result = await post("student", "work:chunk", {
        ...student,
        uploadId: raw.id,
        totalBytes: payload.length,
        offset,
        data: payload.subarray(offset, offset + chunkBytes).toString("base64"),
      });
      assert.equal(result.status, 200);
      assert.equal(
        result.data.receivedBytes,
        Math.min(offset + chunkBytes, payload.length),
      );
    }
    assert.deepEqual(
      (await post("student", "work:sync", { ...student, uploadId: raw.id }))
        .data.acknowledgedSnapshotIds,
      [raw.id],
    );
    const url = `${base}/api/dashboard/work-snapshots?seatId=seat-1`;
    const list = await (await fetch(`${url}&view=list`)).json();
    const response = await fetch(
      `${url}&view=detail&sessionId=${list.sessionId}&snapshotId=${raw.id}`,
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.sources[0].content.length, 1024 * 1024);
    assert.equal(data.sources[0].truncated, true);
  },
);

test("dashboard list contains metadata only and detail is scoped to the current session", async (t) => {
  const { base, post, clientId } = await setup(t);
  const student = { seatId: "seat-1", clientId };
  await post("student", "connect", student);
  const raw = {
    ...snapshot(),
    sources: [{ file: "example.py", content: "print(42)", startLine: 1 }],
  };
  await post("student", "work:sync", { ...student, workSnapshots: [raw] });
  const url = `${base}/api/dashboard/work-snapshots?seatId=seat-1`;
  const listResponse = await fetch(`${url}&view=list`);
  const list = await listResponse.json();
  assert.deepEqual(list.items, [
    { id: raw.id, capturedAt: raw.capturedAt, trigger: raw.trigger },
  ]);
  const unchanged = await fetch(`${url}&view=list`, {
    headers: { "If-None-Match": listResponse.headers.get("ETag") },
  });
  assert.equal(unchanged.status, 304);
  const detailUrl = `${url}&view=detail&sessionId=${list.sessionId}&snapshotId=${raw.id}`;
  const detail = await (await fetch(detailUrl)).json();
  assert.equal(detail.sources[0].content, "print(42)");
  await post("student", "disconnect", student);
  await post("student", "connect", student);
  assert.equal((await fetch(detailUrl)).status, 404);
});

test("commit slots permit two small independent uploads and reject excess work without losing chunks", async (t) => {
  const { createChunkUploads } = await import("../../src/http/chunkUploads.js");
  const uploads = createChunkUploads({ maxConcurrentCommits: 2 });
  t.after(() => uploads.close());
  const bodies = await Promise.all(
    Array.from({ length: 3 }, async (_, index) => {
      const raw = snapshot();
      const payload = Buffer.from(JSON.stringify(raw));
      const body = {
        seatId: `seat-${index}`,
        clientId: randomUUID(),
        uploadId: raw.id,
      };
      assert.equal(
        (
          await uploads.chunk({
            ...body,
            offset: 0,
            totalBytes: payload.length,
            data: payload.toString("base64"),
          })
        ).status,
        200,
      );
      return body;
    }),
  );
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const operation = async (metadata, path) => {
    assert.equal(JSON.parse(await readFile(path, "utf8")).id, metadata.id);
    assert.equal(metadata.sources, undefined);
    await gate;
    return { status: 200, data: { ok: true } };
  };
  const first = uploads.commit(bodies[0], operation);
  const second = uploads.commit(bodies[1], operation);
  try {
    assert.equal((await uploads.commit(bodies[2], operation)).status, 429);
  } finally {
    release();
    await Promise.all([first, second]);
  }
  assert.equal((await uploads.commit(bodies[2], operation)).status, 200);
});

test("concurrent chunked work:sync commits above maxConcurrentCommits queue and succeed", async (t) => {
  const { post } = await setup(t, { maxConcurrentCommits: 2 });
  const students = await Promise.all(
    Array.from({ length: 6 }, async (_, index) => {
      const student = { seatId: `seat-${index + 1}`, clientId: randomUUID() };
      const connected = await post("student", "connect", student);
      assert.equal(connected.status, 200);
      return student;
    }),
  );
  const uploads = await Promise.all(
    students.map(async (student, index) => {
      const raw = {
        ...snapshot(),
        sources: [
          {
            file: `task_${index}.py`,
            content: `print(${index})\n`.repeat(200),
            startLine: 1,
          },
        ],
      };
      const payload = Buffer.from(JSON.stringify(raw));
      const chunk = await post("student", "work:chunk", {
        ...student,
        uploadId: raw.id,
        offset: 0,
        totalBytes: payload.length,
        data: payload.toString("base64"),
      });
      assert.equal(chunk.status, 200);
      return { student, uploadId: raw.id };
    }),
  );
  const results = await Promise.all(
    uploads.map(({ student, uploadId }) =>
      post("student", "work:sync", { ...student, uploadId }),
    ),
  );
  assert.deepEqual(
    results.map((result) => result.status),
    uploads.map(() => 200),
  );
});
