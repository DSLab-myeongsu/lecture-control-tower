import { test } from "node:test";
import assert from "node:assert/strict";
import { createOnlineQuestions } from "../../src/repositories/onlineQuestions.js";

test("question snapshots remain isolated and refresh after writes", () => {
  const store = createOnlineQuestions();
  const student = { clientId: "student-a", seatId: "online-1" };
  const otherStudent = { clientId: "student-b", seatId: "online-2" };
  assert.deepEqual(store.snapshot(), []);
  assert.deepEqual(store.forStudent(student), []);
  const { question } = store.create(student, "question", 1);
  store.snapshot()[0].text = "changed";
  store.forStudent(student)[0].text = "changed";
  assert.equal(store.snapshot()[0].text, "question");
  assert.equal(store.forStudent(student)[0].text, "question");
  assert.deepEqual(store.forStudent(otherStudent), []);
  assert.equal(store.answer(question.id, "answer").status, 200);
  assert.equal(store.snapshot()[0].answer, "answer");
  assert.equal(store.forStudent(student)[0].answer, "answer");
});
