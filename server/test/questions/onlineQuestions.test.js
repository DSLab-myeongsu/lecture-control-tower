import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createLectureServer } from "../../test-support/studentAuth.js";
import { makeClient } from "../../test-support/httpClient.js";

test("onsite and online questions are separate from help and scoped to the originating client", async (t) => {
  const server = createLectureServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const { post, dashboard } = makeClient(
    t,
    `http://127.0.0.1:${server.address().port}`,
  );
  const online = { seatId: "online-1", clientId: randomUUID() };
  const other = { seatId: "online-2", clientId: randomUUID() };
  const onsite = { seatId: "seat-1", clientId: randomUUID() };
  for (const student of [online, other, onsite])
    assert.equal((await post("student/connect", student)).status, 200);
  assert.equal((await post("student/help-request", online)).status, 403);
  assert.equal((await post("student/help-request", onsite)).status, 200);
  assert.equal(
    (await post("student/questions/send", { ...online, text: " " })).status,
    400,
  );
  let initial;
  const viewer = await dashboard((events) => {
    initial = once(events, "online-questions");
  });
  assert.deepEqual((await initial)[0], []);
  const onsiteQuestion = await post("student/questions/send", {
    ...onsite,
    text: "현장 질문",
  });
  assert.equal(onsiteQuestion.status, 200);
  assert.equal(
    (await post("dashboard/questions/answer", {
      id: onsiteQuestion.data.question.id,
      text: "현장 답변",
    })).status,
    200,
  );
  assert.equal(
    (await post("student/questions/list", onsite)).data.questions[0].answer,
    "현장 답변",
  );
  assert.equal(
    (await post("student/heartbeat", onsite)).data.questionReplyCount,
    1,
  );
  const changed = once(viewer, "online-question-changed");
  const created = await post("student/questions/send", {
    ...online,
    text: "  질문입니다.  ",
  });
  assert.equal(created.status, 200);
  const question = created.data.question;
  assert.equal(question.text, "질문입니다.");
  assert.equal(question.clientId, undefined);
  assert.equal((await changed)[0].id, question.id);
  assert.equal(
    (await post("student/questions/list", other)).data.questions.length,
    0,
  );
  assert.equal(
    (
      await post("student/questions/list", {
        ...online,
        clientId: other.clientId,
      })
    ).status,
    403,
  );
  assert.equal(
    (await post("student/heartbeat", online)).data.questionReplyCount,
    0,
  );
  assert.equal(
    (
      await post("dashboard/questions/answer", {
        id: question.id,
        text: "답변입니다.",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await post("dashboard/questions/answer", {
        id: question.id,
        text: "중복 답변",
      })
    ).status,
    409,
  );
  assert.equal(
    (await post("student/heartbeat", online)).data.questionReplyCount,
    1,
  );
  assert.equal(
    (await post("student/heartbeat", other)).data.questionReplyCount,
    0,
  );
  assert.equal(
    (await post("student/questions/list", online)).data.questions[0].answer,
    "답변입니다.",
  );
  await post("student/disconnect", online);
  const replacement = { ...online, clientId: randomUUID() };
  await post("student/connect", replacement);
  assert.deepEqual(
    (await post("student/questions/list", replacement)).data.questions,
    [],
  );
  await post("student/disconnect", replacement);
  await post("student/connect", online);
  assert.equal(
    (await post("student/questions/list", online)).data.questions[0].answer,
    "답변입니다.",
  );
});

test("question history survives restart and completed questions release pending capacity", async (t) => {
  const { createOnlineQuestions } =
    await import("../../src/repositories/onlineQuestions.js");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = mkdtempSync(join(tmpdir(), "lct-questions-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "questions.json");
  const student = { clientId: randomUUID(), seatId: "online-1" };
  let store = createOnlineQuestions(file, "lecture-a");
  for (let index = 0; index < 100; index++)
    assert.equal(store.create(student, "question", 1).status, 200);
  assert.equal(store.create(student, "overflow", 1).status, 409);
  const id = store.snapshot()[0].id;
  assert.equal(store.answer(id, "answer").status, 200);
  store = createOnlineQuestions(file, "lecture-a");
  const original = store.snapshot().find((question) => question.id === id);
  const replay = store.answer(id, " answer ");
  assert.equal(replay.status, 200);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.question, original);
  assert.equal(store.answer(id, "different").status, 409);
  assert.equal(store.replyCount(student), 1);
  assert.equal(store.create(student, "next", 1).status, 200);
  assert.equal(createOnlineQuestions(file, "lecture-b").snapshot().length, 0);
});
