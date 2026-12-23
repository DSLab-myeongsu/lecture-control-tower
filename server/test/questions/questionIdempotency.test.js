import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOnlineQuestions } from "../../src/repositories/onlineQuestions.js";
test("question request is idempotent across restart and scoped to student", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-question-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "questions.json");
  const student = { clientId: randomUUID(), seatId: "online-1" };
  const requestId = randomUUID();
  const first = createOnlineQuestions(file, "lecture").create(
    student,
    "question",
    1,
    requestId,
  );
  const store = createOnlineQuestions(file, "lecture");
  assert.equal(
    store.create(student, "question", 1, requestId).question.id,
    first.question.id,
  );
  assert.equal(store.create(student, "different", 1, requestId).status, 409);
  assert.equal(store.snapshot().length, 1);
  assert.equal(first.question.requestId, undefined);
  assert.equal(
    store.create(
      { ...student, clientId: randomUUID() },
      "question",
      1,
      requestId,
    ).status,
    200,
  );
});
