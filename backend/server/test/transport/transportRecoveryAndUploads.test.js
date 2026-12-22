import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import {
  createLectureServer,
  fetch,
  authHeaders,
} from "../../test-support/studentAuth.js";
import {
  createChunkUploads,
  CHUNK_BYTES,
  MAX_SNAPSHOT_BYTES,
} from "../../src/http/chunkUploads.js";
import { loadConfig } from "../../src/config.js";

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
  const dashboardId = randomUUID();
  async function post(role, action, body, runId, headers = {}) {
    const response = await fetch(`${base}/api/${role}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        id: randomUUID(),
        clientId: role === "student" ? body.clientId : dashboardId,
        runId,
        body,
      }),
    });
    return {
      status: response.status,
      data: await response.json(),
      retryAfter: response.headers.get("retry-after"),
    };
  }
  return { base, post };
}
const studentAt = (seatId = "seat-1") => ({ seatId, clientId: randomUUID() });
const snapshot = () => ({
  dashboardVersion: 1,
  id: randomUUID(),
  capturedAt: new Date().toISOString(),
  trigger: "file_saved",
  execution: {},
});
const uploadHeaders = (student, runId) =>
  authHeaders("work:sync", student, runId);
async function workList(base, student) {
  const response = await fetch(
    `${base}/api/dashboard/work-snapshots?seatId=${student.seatId}&view=list`,
  );
  return response.json();
}

async function waitForOfflineList(base, student) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (!(await workList(base, student)).sessionId) return;
    await sleep(100);
  }
  assert.fail("session did not expire");
}

test(
  "same client restores work and AI consent after timeout; replacement and explicit disconnect isolate state",
  { timeout: 25000 },
  async (t) => {
    const { base, post } = await setup(t, {
      // 병렬 테스트의 CPU 부하로 정상 요청 중 세션이 만료되지 않도록 여유를 둔다.
      sessionTimeoutMs: 2000,
      sessionRecoveryMs: 5000,
    });
    const student = studentAt();
    const { data: registration } = await post("student", "connect", student);
    const runId = registration.runId;
    const raw = { ...snapshot(), trigger: "diagnostic_error" };
    const telemetry = {
      summaryOnly: true,
      schemaVersion: 1,
      capturedAt: raw.capturedAt,
      diagnostics: { counts: { errors: 1 } },
    };
    assert.equal(
      (
        await post(
          "student",
          "work:sync",
          {
            ...student,
            workSnapshots: [raw],
            aiAnalysisAllowed: true,
            telemetry,
          },
          runId,
        )
      ).status,
      200,
    );
    const before = await workList(base, student);
    assert.equal(before.items[0].id, raw.id);
    await waitForOfflineList(base, student);
    assert.equal(
      (await post("student", "heartbeat", student, runId)).status,
      404,
    );
    assert.equal(
      (await post("student", "connect", { ...student, runId }, runId)).status,
      200,
    );
    const restored = await workList(base, student);
    assert.equal(restored.sessionId, before.sessionId);
    assert.deepEqual(restored.items, before.items);
    assert.equal(restored.aiAllowed, true);
    assert.equal(restored.aiDiagnosableSnapshotId, raw.id);
    assert.equal(restored.aiSnapshotIds, undefined);
    await waitForOfflineList(base, student);
    const replacement = studentAt();
    assert.equal((await post("student", "connect", replacement)).status, 409);
    // 예약 좌석은 기존 학생의 명시적 해제 또는 조교 해제 이후에만 재사용한다.
    assert.equal(
      (await post("student", "disconnect", student, runId)).status,
      200,
    );
    assert.equal((await post("student", "connect", replacement)).status, 200);
    const fresh = await workList(base, replacement);
    assert.notEqual(fresh.sessionId, before.sessionId);
    assert.deepEqual(fresh.items, []);
    assert.equal(fresh.aiAllowed, false);
    assert.equal(
      (await post("student", "connect", { ...student, runId }, runId)).status,
      409,
    );
    assert.equal(
      (await post("student", "disconnect", replacement, runId)).status,
      200,
    );
    assert.equal(
      (await post("student", "connect", { ...student, runId }, runId)).status,
      200,
    );
    assert.notEqual(
      (await workList(base, student)).sessionId,
      before.sessionId,
    );
  },
);

test(
  "expired recovery and explicit offline disconnect cannot restore old session",
  { timeout: 20000 },
  async (t) => {
    // 실제 요청과 주기적 세션 정리 로직은 유지하고, 만료 판정 시각만 제어한다.
    // 병렬 실행 중 CPU 지연으로 복구 가능 구간이 지나가는 경쟁 조건을 방지한다.
    let currentTime = Date.now();
    t.mock.method(Date, "now", () => currentTime);
    const sessionTimeoutMs = 100;
    const sessionRecoveryMs = 400;
    const { base, post } = await setup(t, {
      sessionTimeoutMs,
      sessionRecoveryMs,
    });
    const student = studentAt();
    const registration = await post("student", "connect", student);
    assert.equal(registration.status, 200);
    const runId = registration.data.runId;
    const original = (await workList(base, student)).sessionId;
    assert.ok(original);
    currentTime += sessionTimeoutMs + 1;
    await waitForOfflineList(base, student);
    currentTime += sessionRecoveryMs + 1;
    const reconnected = await post(
      "student",
      "connect",
      { ...student, runId },
      runId,
    );
    assert.equal(reconnected.status, 200);
    const second = (await workList(base, student)).sessionId;
    assert.ok(second);
    assert.notEqual(second, original);
    currentTime += sessionTimeoutMs + 1;
    await waitForOfflineList(base, student);
    assert.equal(
      (await post("student", "disconnect", student, runId)).status,
      200,
    );
    const fresh = await post(
      "student",
      "connect",
      { ...student, runId },
      runId,
    );
    assert.equal(fresh.status, 200);
    const finalSession = (await workList(base, student)).sessionId;
    assert.ok(finalSession);
    assert.notEqual(finalSession, second);
  },
);

test("per-seat reservations cap concurrent pending entries and reserved bytes; release allows next upload", async (t) => {
  const uploads = createChunkUploads();
  t.after(() => uploads.close());
  const student = studentAt();
  const tiny = () => ({
    ...student,
    uploadId: randomUUID(),
    offset: 0,
    totalBytes: 1,
    data: Buffer.from("x"),
  });
  const results = await Promise.all(
    Array.from({ length: 5 }, () => uploads.chunk(tiny())),
  );
  assert.equal(results.filter((result) => result.status === 200).length, 2);
  assert.equal(
    results.filter((result) => result.data.code === "SEAT_UPLOAD_LIMIT").length,
    3,
  );
  assert.equal(
    (await uploads.chunk({ ...tiny(), ...studentAt("seat-2") })).status,
    200,
  );
  await uploads.discardSeat(student.seatId);
  assert.equal(
    (
      await uploads.chunk({
        ...tiny(),
        totalBytes: MAX_SNAPSHOT_BYTES,
        data: Buffer.alloc(CHUNK_BYTES),
      })
    ).status,
    200,
  );
  assert.equal((await uploads.chunk(tiny())).data.code, "SEAT_UPLOAD_LIMIT");
  await uploads.discardSeat(student.seatId);
  assert.equal((await uploads.chunk(tiny())).status, 200);
});

test(
  "binary chunk upload preserves original UTF-8 bytes, retries and commit ACK",
  { timeout: 20000 },
  async (t) => {
    const { base, post } = await setup(t);
    const student = studentAt();
    const registration = await post("student", "connect", student);
    assert.equal(registration.data.binaryChunks, true);
    const runId = registration.data.runId;
    const analysisTarget = {
      id: randomUUID(),
      kind: "diagnostic_error",
      file: "example.py",
      diagnosticId: "a".repeat(64),
      line: 1,
    };
    const raw = {
      ...snapshot(),
      trigger: "diagnostic_error",
      analysisTarget,
      sources: [
        { file: "example.py", content: "한".repeat(1500000), startLine: 1 },
      ],
    };
    const payload = Buffer.from(JSON.stringify(raw));
    const headers = uploadHeaders(student, runId);
    async function chunk(
      offset,
      bytes = payload.subarray(offset, offset + CHUNK_BYTES),
      overrides = {},
    ) {
      const response = await fetch(`${base}/api/student/work:chunk`, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/octet-stream",
          "X-LCT-Action-Id": randomUUID(),
          "X-LCT-Upload-Id": raw.id,
          "X-LCT-Offset": String(offset),
          "X-LCT-Total-Bytes": String(payload.length),
          ...overrides,
        },
        body: bytes,
      });
      return { status: response.status, data: await response.json() };
    }
    // 서버 실행 ID는 본문 수신 전에 검증하므로 최소 크기의 요청을 사용한다.
    const staleRunResponse = await chunk(0, payload.subarray(0, 1), {
      "X-LCT-Run-Id": "old-run",
    });

    assert.equal(staleRunResponse.status, 409);
    assert.equal(staleRunResponse.data.code, "SERVER_RUN_CHANGED");
    assert.equal((await chunk(CHUNK_BYTES)).status, 410);
    assert.equal((await chunk(0)).data.receivedBytes, CHUNK_BYTES);
    assert.equal((await chunk(0)).data.receivedBytes, CHUNK_BYTES);
    assert.equal((await chunk(CHUNK_BYTES)).data.receivedBytes, payload.length);
    assert.deepEqual(
      (
        await post(
          "student",
          "work:sync",
          {
            ...student,
            uploadId: raw.id,
            aiAnalysisAllowed: true,
            telemetry: {
              summaryOnly: true,
              schemaVersion: 1,
              capturedAt: raw.capturedAt,
              errorEvidenceAt: raw.capturedAt,
              analysisTargetId: analysisTarget.id,
              diagnostics: { counts: { errors: 1 } },
            },
          },
          runId,
          headers,
        )
      ).data.acknowledgedSnapshotIds,
      [raw.id],
    );
    const list = await workList(base, student);
    const detail = await (
      await fetch(
        `${base}/api/dashboard/work-snapshots?seatId=${student.seatId}&view=detail&sessionId=${list.sessionId}&snapshotId=${raw.id}`,
      )
    ).json();
    assert.equal(
      detail.sources[0].content,
      raw.sources[0].content.slice(0, 1024 * 1024),
    );
    assert.equal(detail.sources[0].truncated, true);
    assert.equal(detail.analysisTarget.id, analysisTarget.id);
    assert.equal(list.aiDiagnosableSnapshotId, raw.id);
  },
);

test(
  "stalled upload occupies only its own seat slot while heartbeat acknowledges Ping",
  { timeout: 10000 },
  async (t) => {
    const { base, post } = await setup(t);
    const first = studentAt();
    const second = studentAt("seat-2");
    const runId = (await post("student", "connect", first)).data.runId;
    await post("student", "connect", second);
    const headers = uploadHeaders(first, runId);
    const upload = request(`${base}/api/student/work:sync`, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
        "Content-Length": 1000,
      },
    });
    upload.on("error", () => {});
    t.after(() => upload.destroy());
    await new Promise((resolve) => upload.write("{", resolve));
    await sleep(80);
    const busy = await post("student", "work:sync", first, runId, headers);
    assert.equal(busy.status, 429);
    assert.equal(busy.retryAfter, "2");
    assert.equal(
      (
        await post(
          "student",
          "work:sync",
          second,
          runId,
          uploadHeaders(second, runId),
        )
      ).status,
      200,
    );
    assert.equal(
      (await post("dashboard", "ping", { seatId: first.seatId }, runId)).status,
      200,
    );
    const pingId = (await post("student", "heartbeat", first, runId)).data
      .pingId;
    assert.ok(pingId);
    assert.equal(
      (
        await post(
          "student",
          "heartbeat",
          { ...first, acknowledgedPing: randomUUID() },
          runId,
        )
      ).data.pingId,
      pingId,
    );
    const telemetry = {
      summaryOnly: true,
      schemaVersion: 1,
      capturedAt: new Date().toISOString(),
      diagnostics: { counts: { errors: 0 } },
      runtimeError: true,
    };
    const heartbeat = await post(
      "student",
      "heartbeat",
      { ...first, acknowledgedPing: pingId, telemetry },
      runId,
    );
    assert.equal(heartbeat.data.pingId, null);
    assert.equal(heartbeat.data.telemetryAccepted, true);
    upload.destroy();
  },
);

test("lecture name survives new server runs without reusing run IDs", async (t) => {
  assert.equal(
    loadConfig({ STUDENT_ACCESS_CODE: "test" }).lectureId,
    "Lecture Control Tower",
  );
  assert.throws(
    () =>
      loadConfig({
        STUDENT_ACCESS_CODE: "test",
        LECTURE_NAME: "../../invalid",
      }),
    /LECTURE_NAME/,
  );
  const lectureId = loadConfig({
    STUDENT_ACCESS_CODE: "test",
    LECTURE_NAME: "lesson-2026",
  }).lectureId;
  const first = await setup(t, { lectureId });
  const second = await setup(t, { lectureId });
  const student = studentAt();
  const registration = (await first.post("student", "connect", student)).data;
  const rejected = await second.post("student", "connect", {
    ...student,
    seatNumber: 1,
    runId: registration.runId,
    lectureId: registration.lectureId,
  });
  assert.equal(rejected.status, 409);
  const restarted = (await second.post("student", "connect", studentAt())).data;
  assert.equal(registration.lectureId, lectureId);
  assert.equal(restarted.lectureId, lectureId);
  assert.notEqual(registration.runId, restarted.runId);
});
