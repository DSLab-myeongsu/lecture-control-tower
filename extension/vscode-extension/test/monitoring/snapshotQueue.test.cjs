const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, rm, readFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { createSnapshotQueue } = require("../../src/network/snapshotQueue");

test("disk queue restores pending data, quarantines rejected records and deletes acknowledged records", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-queue-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = { id: randomUUID(), source: "first" };
  const second = { id: randomUUID(), source: "second" };
  const queue = await createSnapshotQueue(root);
  await queue.enqueue(first);
  await queue.enqueue(second);
  const restored = await createSnapshotQueue(root);
  assert.deepEqual(await restored.pending(), [first]);
  await restored.reject([first.id]);
  assert.deepEqual(
    JSON.parse(
      await readFile(join(root, "rejected", `${first.id}.json`), "utf8"),
    ),
    first,
  );
  assert.deepEqual(await restored.pending(), [second]);
  await restored.acknowledge([second.id]);
  assert.deepEqual(await (await createSnapshotQueue(root)).pending(), []);
});

test("queue quota preserves older data instead of silently evicting it", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-quota-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = await createSnapshotQueue(root, { maxBytes: 100 });
  const first = { id: randomUUID() };
  await queue.enqueue(first);
  await assert.rejects(
    queue.enqueue({ id: randomUUID(), source: "x".repeat(100) }),
    /capacity/,
  );
  assert.deepEqual(await queue.pending(), [first]);
});

test("rejected files do not consume pending queue capacity", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-rejected-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = await createSnapshotQueue(root, { maxBytes: 200 });
  const first = { id: randomUUID(), source: "x".repeat(20) };
  const second = { id: randomUUID(), source: "y".repeat(20) };
  await queue.enqueue(first);
  await queue.reject([first.id]);
  await queue.enqueue(second);
  assert.deepEqual(await queue.pending(), [second]);
  assert.deepEqual(
    await (await createSnapshotQueue(root, { maxBytes: 200 })).pending(),
    [second],
  );
});

test("large pending entries expose original disk bytes without deserializing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-file-backed-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = await createSnapshotQueue(root);
  const snapshot = { id: randomUUID(), source: "한글".repeat(100) };
  await queue.enqueue(snapshot);
  const [entry] = await queue.pending({ fileBackedAbove: 100 });
  assert.equal(entry.id, snapshot.id);
  assert.equal(entry.source, undefined);
  assert.equal(
    entry.queueFile.size,
    Buffer.byteLength(JSON.stringify(snapshot)),
  );
  assert.equal(
    await readFile(entry.queueFile.path, "utf8"),
    JSON.stringify(snapshot),
  );
  await queue.acknowledge([entry.id]);
  assert.deepEqual(await queue.pending(), []);
});

test("opt-in lecture ID restores pending files across runs while other scopes remain isolated", async (t) => {
  const { snapshotQueueScope } = require("../../src/network/snapshotQueue");
  const { createHash } = require("node:crypto");
  const root = await mkdtemp(join(tmpdir(), "lct-lecture-queue-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = ["file:///lab"];
  const first = {
    serverUrl: "https://example.test",
    runId: "run-a",
    seatId: "seat-1",
    aiAnalysisAllowed: true,
  };
  const restarted = { ...first, runId: "run-b" };
  const hash = (session) => snapshotQueueScope(session, workspace);
  assert.notEqual(
    hash(first),
    createHash("sha256")
      .update(
        JSON.stringify([
          first.serverUrl,
          first.runId,
          first.seatId,
          first.aiAnalysisAllowed,
          workspace,
        ]),
      )
      .digest("hex"),
  );
  assert.equal(
    hash(first),
    createHash("sha256")
      .update(
        JSON.stringify([
          "official-vscode-v2",
          null,
          first.serverUrl,
          first.runId,
          first.seatId,
          first.aiAnalysisAllowed,
          workspace,
        ]),
      )
      .digest("hex"),
  );
  assert.notEqual(hash(first), hash(restarted));
  const sameLecture = { ...first, lectureId: "lecture-a" };
  const sameLectureAfterRestart = { ...restarted, lectureId: "lecture-a" };
  assert.equal(hash(sameLecture), hash(sameLectureAfterRestart));
  const queued = { id: randomUUID(), source: "print(42)" };
  await (
    await createSnapshotQueue(join(root, hash(sameLecture)))
  ).enqueue(queued);
  assert.deepEqual(
    await (
      await createSnapshotQueue(join(root, hash(sameLectureAfterRestart)))
    ).pending(),
    [queued],
  );
  for (const changed of [
    { lectureId: "lecture-b" },
    { clientId: "other-client" },
    { seatId: "seat-2" },
    { aiAnalysisAllowed: false },
    { serverUrl: "https://other.test" },
  ]) {
    assert.notEqual(
      hash(sameLectureAfterRestart),
      hash({ ...sameLectureAfterRestart, ...changed }),
    );
    assert.deepEqual(
      await (
        await createSnapshotQueue(
          join(root, hash({ ...sameLectureAfterRestart, ...changed })),
        )
      ).pending(),
      [],
    );
  }
  assert.notEqual(
    snapshotQueueScope(sameLectureAfterRestart, ["file:///other"]),
    hash(sameLecture),
  );
});

test("a layout reset isolates pending uploads even if a new seat has the same number and ID", () => {
  const { snapshotQueueScope } = require("../../src/network/snapshotQueue");
  const session = {
    serverUrl: "https://lecture.example",
    lectureId: "lecture-a",
    seatId: "seat-1",
    aiAnalysisAllowed: false,
  };
  const workspace = ["file:///workspace"];
  assert.equal(
    snapshotQueueScope({ ...session, layoutGeneration: "initial" }, workspace),
    snapshotQueueScope(session, workspace),
  );
  assert.notEqual(
    snapshotQueueScope(
      { ...session, layoutGeneration: "reset-generation" },
      workspace,
    ),
    snapshotQueueScope(session, workspace),
  );
});

test("error uploads precede ordinary saves, including after restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-priority-queue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const firstSave = { id: randomUUID(), trigger: "file_saved", hasError: true };
  const failure = {
    id: randomUUID(),
    trigger: "notebook_error",
    hasError: true,
  };
  const secondFailure = {
    id: randomUUID(),
    trigger: "terminal_error",
    hasError: true,
  };
  const queue = await createSnapshotQueue(root);
  await queue.enqueue(firstSave);
  await queue.enqueue(failure);
  await queue.enqueue(secondFailure);
  assert.equal(queue.size(), 3);
  assert.deepEqual(await queue.pending(), [failure]);
  const restored = await createSnapshotQueue(root);
  assert.deepEqual(await restored.pending(), [failure]);
  await restored.acknowledge([failure.id]);
  assert.deepEqual(await restored.pending(), [secondFailure]);
  await restored.reject([secondFailure.id]);
  assert.deepEqual(await restored.pending(), [firstSave]);
  assert.equal(restored.size(), 1);
});

test("ordinary saves cannot exhaust the reserved error quota", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-reserved-queue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = await createSnapshotQueue(root, { maxBytes: 400 });
  const saved = {
    id: randomUUID(),
    trigger: "file_saved",
    source: "x".repeat(100),
  };
  await queue.enqueue(saved);
  await assert.rejects(
    queue.enqueue({ ...saved, id: randomUUID() }),
    /capacity/,
  );
  const failure = {
    id: randomUUID(),
    trigger: "terminal_error",
    source: "y".repeat(100),
  };
  await queue.enqueue(failure);
  assert.equal((await queue.pending())[0].id, failure.id);
  assert.equal(queue.size(), 2);
});

test("help evidence uses reserved capacity and precedes saves after restart", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-help-queue-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = await createSnapshotQueue(root, { maxBytes: 400 });
  const save = {
    id: randomUUID(),
    trigger: "file_saved",
    source: "x".repeat(100),
  };
  const help = {
    id: randomUUID(),
    trigger: "help_requested",
    source: "y".repeat(100),
  };
  await queue.enqueue(save);
  await queue.enqueue(help);
  const restored = await createSnapshotQueue(root, { maxBytes: 400 });
  assert.equal((await restored.pending())[0].id, help.id);
});

test("workspace changes bind pending captures to the original queue without mixing data", async (t) => {
  const {
    createScopedSnapshotQueue,
    snapshotQueueScope,
  } = require("../../src/network/snapshotQueue");
  const root = await require("node:fs/promises").mkdtemp(
    join(require("node:os").tmpdir(), "lct-scoped-"),
  );
  t.after(() =>
    require("node:fs/promises").rm(root, { recursive: true, force: true }),
  );
  const session = {
    clientId: randomUUID(),
    serverUrl: "http://localhost",
    lectureId: "lecture",
    seatId: "seat-1",
    aiAnalysisAllowed: false,
  };
  let folders = ["file:///first"];
  const queue = await createScopedSnapshotQueue(root, session, () => folders);
  const enqueueFirst = queue.bindCapture();
  folders = ["file:///second"];
  const enqueueSecond = queue.bindCapture();
  const first = { id: randomUUID(), trigger: "connected" };
  const second = { id: randomUUID(), trigger: "file_saved" };
  await enqueueFirst(first);
  await enqueueSecond(second);
  const oldQueue = await createSnapshotQueue(
    join(root, snapshotQueueScope(session, ["file:///first"])),
  );
  const newQueue = await createSnapshotQueue(
    join(root, snapshotQueueScope(session, ["file:///second"])),
  );
  assert.equal((await oldQueue.pending())[0].id, first.id);
  assert.equal((await newQueue.pending())[0].id, second.id);
  assert.equal((await queue.pending())[0].id, second.id);
  await queue.acknowledge([second.id]);
  assert.deepEqual(await queue.pending(), []);
  folders = ["file:///first"];
  assert.equal((await queue.pending())[0].id, first.id);
  await queue.acknowledge([first.id]);
});

test("concurrent queue handles preserve both writes and refresh acknowledgements", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-concurrent-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const [firstQueue, secondQueue] = await Promise.all([
    createSnapshotQueue(root),
    createSnapshotQueue(root),
  ]);
  const first = { id: randomUUID() },
    second = { id: randomUUID() };
  await Promise.all([firstQueue.enqueue(first), secondQueue.enqueue(second)]);
  await firstQueue.acknowledge([first.id]);
  assert.deepEqual(await secondQueue.pending(), [second]);
});

test("stale lock owned by a dead process is recovered automatically", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-stale-lock-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await require("node:fs/promises").writeFile(
    join(root, ".queue.lock"),
    "99999999",
    { mode: 0o600 },
  );
  const queue = await createSnapshotQueue(root);
  const item = { id: randomUUID(), trigger: "connected" };
  await queue.enqueue(item);
  assert.equal((await queue.pending())[0].id, item.id);
});

test("canRecover reflects queue capacity after a transaction until cooldown elapses", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-can-recover-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = await createSnapshotQueue(root, { maxBytes: 400 });
  assert.equal(queue.canRecover(), true);
  const save = {
    id: randomUUID(),
    trigger: "help_requested",
    source: "x".repeat(150),
  };
  await queue.enqueue(save);
  assert.equal(queue.canRecover(), false);
  await queue.acknowledge([save.id]);
  assert.equal(queue.canRecover(), true);
});
