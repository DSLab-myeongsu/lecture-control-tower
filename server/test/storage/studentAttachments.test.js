import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAttachments,
  isValidAttachmentPath,
} from "../../src/repositories/studentAttachments.js";

test("attachment storage validates JPEG only and retains the first value for a duplicate ID", (t) => {
  const attachments = createAttachments();
  t.after(() => attachments.clear());
  const jpeg = "data:image/jpeg;base64,/9j/2Q==";
  const otherJpeg = "data:image/jpeg;base64,/9j/Af/Z";
  assert.equal(attachments.validate(jpeg), null);
  assert.equal(attachments.validate(otherJpeg), null);
  assert.ok(attachments.validate("data:image/png;base64,AAAA"));
  assert.ok(attachments.validate("data:image/jpeg;base64,/9j/AAAA"));
  assert.ok(
    attachments.validate(
      "data:image/jpeg;base64,/9j/" + "A".repeat(3 * 1024 * 1024),
    ),
  );
  attachments.save("question-1", jpeg);
  attachments.save("question-1", otherJpeg);
  assert.equal(attachments.get("question-1"), jpeg);
  attachments.remove("question-1");
  assert.equal(attachments.get("question-1"), undefined);
  attachments.save("question-2", jpeg);
  attachments.clear();
  assert.equal(attachments.get("question-2"), undefined);
});

test("retained help capture has no automatic expiration timer", (t) => {
  const attachments = createAttachments();
  t.after(() => attachments.clear());
  const jpeg = "data:image/jpeg;base64,/9j/2Q==";
  const supportsObjectTimers =
    Number(process.versions.node.split(".")[0]) >= 20;
  t.mock.timers.enable(
    supportsObjectTimers ? { apis: ["setTimeout"] } : ["setTimeout"],
  );
  attachments.save("help-1", jpeg, { retain: true });
  t.mock.timers.tick(31 * 60_000);
  assert.equal(attachments.get("help-1"), jpeg);
});

test("question images persist immediately, help images persist on label, and both survive restart", () => {
  const root = mkdtempSync(join(tmpdir(), "lct-attachments-"));
  const runDirectory = join(root, "AI_Agent", "run-1");
  const jpeg = "data:image/jpeg;base64,/9j/2Q==";
  try {
    const attachments = createAttachments({ runDirectory });
    const qPath = attachments.save("q-1", jpeg, {
      category: "questions",
      persist: true,
    });
    assert.equal(qPath, "attachments/questions/q-1.jpg");
    assert.ok(existsSync(join(runDirectory, qPath)));
    assert.deepEqual(
      readFileSync(join(runDirectory, qPath)),
      Buffer.from(jpeg.slice("data:image/jpeg;base64,".length), "base64"),
    );

    // 조교 호출 이미지는 라벨링 전에는 메모리에만 유지
    const initialHelpPath = attachments.save("h-1", jpeg, {
      retain: true,
      category: "help",
      persist: false,
    });
    assert.equal(initialHelpPath, null);
    assert.equal(
      existsSync(join(runDirectory, "attachments/help/h-1.jpg")),
      false,
    );
    assert.equal(attachments.get("h-1"), jpeg);

    // 라벨링 완료 시 디스크에 저장
    const hPath = attachments.persist("h-1", "help");
    assert.equal(hPath, "attachments/help/h-1.jpg");
    assert.ok(existsSync(join(runDirectory, hPath)));

    // 메모리 정리/질문 답변/서버 재시작 이후에도 파일에서 다시 조회 가능
    attachments.remove("q-1");
    attachments.clear();
    assert.equal(attachments.get("q-1", { path: qPath }), jpeg);

    const restarted = createAttachments({
      runDirectory: join(root, "AI_Agent", "run-2"),
    });
    assert.equal(restarted.get("q-1", { path: qPath, runDirectory }), jpeg);
    assert.equal(restarted.get("h-1", { path: hPath, runDirectory }), jpeg);

    // 경로 탐색 공격 차단
    assert.equal(isValidAttachmentPath("../secret.jpg"), false);
    assert.equal(
      isValidAttachmentPath("attachments/questions/../h-1.jpg"),
      false,
    );
    assert.equal(isValidAttachmentPath("attachments/questions/q-1.jpg"), true);
    assert.equal(
      restarted.get("q-1", {
        path: "attachments/questions/../secret.jpg",
        runDirectory,
      }),
      undefined,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("persisted attachments enforce LRU memory cap and reload transparently from disk", (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-att-lru-"));
  const runDirectory = join(root, "run-lru");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const jpegA = "data:image/jpeg;base64,/9j/2Q==";
  const jpegB = "data:image/jpeg;base64,/9j/Af/Z";
  const attachments = createAttachments({
    runDirectory,
    maxPersistedCacheBytes: jpegA.length + 4,
  });
  t.after(() => attachments.clear());

  const pathA = attachments.save("att-a", jpegA, {
    category: "questions",
    persist: true,
  });
  const pathB = attachments.save("att-b", jpegB, {
    category: "questions",
    persist: true,
  });
  assert.ok(pathA && pathB);
  assert.equal(attachments.stats().volatileBytes, 0);
  assert.ok(attachments.stats().persistedCacheBytes <= jpegA.length + 4);
  assert.equal(attachments.stats().cachedCount, 1);

  // 메모리에서 축출된 att-a도 디스크 경로로 투명하게 복구된다.
  assert.equal(attachments.get("att-a", { path: pathA }), jpegA);
  assert.equal(attachments.get("att-b", { path: pathB }), jpegB);
});
