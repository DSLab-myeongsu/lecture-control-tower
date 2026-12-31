import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createUploadWorkerPool } from "../../src/http/json.js";

test("closing an upload worker pool does not close an existing or newly created pool", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "lct-upload-pool-"));
  const firstPool = createUploadWorkerPool();
  const secondPool = createUploadWorkerPool();
  context.after(async () => {
    firstPool.close();
    secondPool.close();
    await rm(directory, { recursive: true, force: true });
  });
  const path = join(directory, "body.json");
  const payload = { message: "독립 업로드 워커" };
  await writeFile(path, JSON.stringify(payload));
  assert.deepEqual(await firstPool.processUpload({ path }), payload);
  assert.deepEqual(await secondPool.processUpload({ path }), payload);

  // 종료된 서버는 요청을 거부하지만, 다른 서버와 새 서버는 정상 처리한다.
  firstPool.close();
  await assert.rejects(firstPool.processUpload({ path }), {
    code: "SERVER_CLOSING",
    status: 503,
  });
  assert.deepEqual(await secondPool.processUpload({ path }), payload);

  const restartedPool = createUploadWorkerPool();
  context.after(() => restartedPool.close());
  assert.deepEqual(await restartedPool.processUpload({ path }), payload);
});

test("upload worker pool rejects excess queued jobs with HTTP 503 when waiting queue is full", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "lct-upload-queue-cap-"));
  const pool = createUploadWorkerPool({ maxWaitingJobs: 2 });
  context.after(async () => {
    pool.close();
    await rm(directory, { recursive: true, force: true });
  });
  const path = join(directory, "body.json");
  await writeFile(path, JSON.stringify({ ok: true }));

  // 6개 활성 워커 + 2개 대기 큐까지 수용하고, 초과 요청은 503 UPLOAD_QUEUE_FULL로 거절한다.
  const accepted = Array.from({ length: 8 }, () => pool.processUpload({ path }));
  await assert.rejects(pool.processUpload({ path }), {
    code: "UPLOAD_QUEUE_FULL",
    status: 503,
  });
  const results = await Promise.all(accepted);
  assert.equal(results.length, 8);
  for (const item of results) assert.deepEqual(item, { ok: true });
});
