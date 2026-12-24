import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  readdirSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createLectureServer } from "../../test-support/studentAuth.js";
import { makeClient } from "../../test-support/httpClient.js";

test("production storage isolates lecture and run data", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-unified-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  async function start(lectureName) {
    const server = createLectureServer({
      lectureName,
      unifiedRunStorage: true,
      activityLogFile: join(root, "activity.json"),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeEventStreams();
      server.closeAllConnections();
      server.close();
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    return { ...makeClient(t, base), base };
  }
  const first = await start("AI_Agent");
  const online = { seatId: "online-1", clientId: randomUUID() };
  const onsite = { seatId: "seat-1", clientId: randomUUID() };
  for (const student of [online, onsite])
    assert.equal((await first.post("student/connect", student)).status, 200);
  assert.equal(
    (
      await first.post("student/questions/send", {
        ...online,
        text: "question",
      })
    ).status,
    200,
  );
  assert.equal((await first.post("student/help-request", onsite)).status, 200);
  const lecture = join(root, "activity", "AI_Agent");
  const firstRun = join(lecture, readdirSync(lecture)[0]);
  for (const name of [
    "activity.jsonl",
    "help-requests.jsonl",
    "questions.jsonl",
    "seat-layout.json",
    "session-revocations.json",
    "telemetry/session.json",
  ])
    assert.ok(existsSync(join(firstRun, name)), name);
  const restarted = await start("AI_Agent");
  await start("데이터 분석");
  assert.deepEqual(
    readdirSync(join(root, "activity")).sort(),
    ["AI_Agent", "데이터 분석"].sort(),
  );
  const session = JSON.parse(
    readFileSync(join(firstRun, "session.json"), "utf8"),
  );
  assert.equal(session.lectureName, "AI_Agent");
  assert.equal(session.lectureId, "AI_Agent");
  const runs = await (
    await fetch(`${restarted.base}/api/dashboard/logs/runs`)
  ).json();
  assert.equal(runs.currentRun.lectureName, "AI_Agent");
  assert.ok(runs.runs.some((run) => run.id === runs.currentRun.id));
  assert.ok(runs.runs.some((run) => run.id === session.id));
  const params = new URLSearchParams({ runId: session.id });
  assert.equal(
    (await fetch(`${restarted.base}/api/dashboard/logs?${params}`)).status,
    200,
  );
  assert.equal(
    (await fetch(`${restarted.base}/api/dashboard/logs/export?${params}`))
      .status,
    200,
  );
  const currentLogs = await (
    await fetch(`${restarted.base}/api/dashboard/logs?page=1`)
  ).json();
  assert.equal(currentLogs.run.id, runs.currentRun.id);
  assert.equal(currentLogs.summary.total, 0);
  assert.equal(readdirSync(lecture).length, 2);
  assert.equal(readdirSync(join(root, "activity", "데이터 분석")).length, 1);
  assert.equal(
    readFileSync(join(firstRun, "questions.jsonl"), "utf8").trim().split("\n")
      .length,
    1,
  );
});

test("missing activity directory does not break log queries or student connection", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-missing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const server = createLectureServer({
    lectureId: "lecture",
    unifiedRunStorage: true,
    activityLogFile: join(root, "activity.json"),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const lecture = join(root, "activity", "lecture");
  const directory = join(lecture, readdirSync(lecture)[0]);
  rmSync(directory, { recursive: true, force: true });
  for (const endpoint of ["logs/runs", "logs"])
    assert.equal(
      (await fetch(`${base}/api/dashboard/${endpoint}`)).status,
      200,
    );
  const client = makeClient(t, base);
  assert.equal(
    (
      await client.post("student/connect", {
        seatId: "seat-1",
        clientId: randomUUID(),
      })
    ).status,
    200,
  );
  const records = readFileSync(join(directory, "activity.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(records[0].type, "student_connected");
  assert.equal((await fetch(`${base}/api/dashboard/logs`)).status, 200);
});
