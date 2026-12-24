import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import WebSocket from "ws";
import { createOnlineQuestions } from "../../src/repositories/onlineQuestions.js";
import { createLectureServer } from "../../test-support/studentAuth.js";
import { makeClient } from "../../test-support/httpClient.js";

const owner = { clientId: "student", seatId: "seat-12" };
const professorQuestion = (store, text = "교수님 질문", options = {}) =>
  store.create(owner, text, 12, undefined, { kind: "professor", ...options })
    .question;

test("tags support creation, reuse, removal and journal recovery without exposing mutable arrays", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-question-tags-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "questions.json");
  let store = createOnlineQuestions(file, "lecture");
  const first = store.create(owner, "첫 질문", 12).question;
  const second = store.create(owner, "다음 질문", 12).question;
  const tagged = store.setTags(
    first.id,
    [" Python ", "python", "환경   설정"],
    0,
  );
  assert.equal(tagged.status, 200);
  assert.deepEqual(tagged.question.tags, ["Python", "환경 설정"]);
  tagged.question.tags.push("mutated");
  store.snapshot()[0].tags?.push("mutated");
  assert.deepEqual(store.snapshot().find((q) => q.id === first.id).tags, [
    "Python",
    "환경 설정",
  ]);
  store
    .forStudent(owner)
    .find((q) => q.id === first.id)
    .tags.push("mutated");
  assert.equal(
    store.forStudent(owner).find((q) => q.id === first.id).tags.length,
    2,
  );
  assert.equal(store.setTags(second.id, ["PYTHON"], 0).status, 200);
  assert.deepEqual(store.snapshot().find((q) => q.id === second.id).tags, [
    "Python",
  ]);
  assert.equal(store.setTags(first.id, [], 1).status, 200);
  assert.equal(store.setTags(second.id, [], 1).status, 200);
  store = createOnlineQuestions(file, "lecture");
  assert.deepEqual(new Set(store.tags()), new Set(["Python", "환경 설정"]));
  assert.deepEqual(store.snapshot().find((q) => q.id === first.id).tags, []);
  assert.deepEqual(createOnlineQuestions(file, "other-lecture").tags(), []);
});

test("tag edits validate input and cannot overwrite another assistant's changes", () => {
  const store = createOnlineQuestions();
  const question = store.create(owner, "질문", 12).question;
  for (const tags of [
    null,
    "태그",
    [""],
    ["a\nb"],
    ["x".repeat(41)],
    Array(11).fill("tag"),
  ])
    assert.equal(store.setTags(question.id, tags, 0).status, 400);
  assert.equal(store.setTags(question.id, ["태그"], undefined).status, 400);
  assert.equal(store.setTags(question.id, ["첫 조교"], 0).status, 200);
  assert.equal(store.setTags(question.id, ["다른 조교"], 0).status, 409);
  assert.deepEqual(store.tags(), ["첫 조교"]);
  assert.equal(
    store.setTags(professorQuestion(store).id, ["태그"], 0).status,
    409,
  );
  assert.equal(store.answer(question.id, "답변").status, 200);
  assert.deepEqual(store.snapshot().find((q) => q.id === question.id).tags, [
    "첫 조교",
  ]);
});

test("only selected professor questions reach the instructor and text answers are rejected", () => {
  const store = createOnlineQuestions();
  const first = professorQuestion(store, "<script>질문</script>", {
    anonymous: true,
  });
  const second = professorQuestion(store, "전달하지 않은 질문");
  const practice = store.create(owner, "실습 질문", 12).question;
  assert.deepEqual(store.forInstructor(), []);
  assert.equal(store.answer(first.id, "답변").status, 409);
  assert.equal(store.present(practice.id, true, 0).status, 409);
  assert.equal(store.present(first.id, "true", 0).status, 400);
  const result = store.present(first.id, true, 0);
  assert.equal(result.status, 200);
  assert.deepEqual(store.forInstructor(), [
    {
      id: first.id,
      text: first.text,
      presentedAt: result.question.presentedAt,
    },
  ]);
  assert.equal(
    JSON.stringify(store.forInstructor()).includes(owner.clientId),
    false,
  );
  assert.equal(store.present(first.id, false, 0).status, 409);
  assert.equal(store.present(first.id, false, 1).status, 200);
  assert.deepEqual(store.forInstructor(), []);
  assert.equal(store.present(second.id, true, 0).status, 200);
  assert.equal(store.cancel(owner, second.id).status, 200);
  assert.deepEqual(store.forInstructor(), []);
});

test("instructor queue and completion history survive journal replay", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "lct-instructor-questions-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "questions.json");
  const store = createOnlineQuestions(file, "lecture");
  for (let i = 0; i < 20; i++)
    assert.equal(
      store.present(professorQuestion(store, `질문 ${i}`).id, true, 0).status,
      200,
    );
  assert.equal(store.present(professorQuestion(store).id, true, 0).status, 200);
  const restored = createOnlineQuestions(file, "lecture");
  assert.deepEqual(restored.forInstructor(), store.forInstructor());
  assert.equal(
    restored.completeProfessor(restored.forInstructor()[0].id, 1).status,
    200,
  );
  assert.equal(restored.forInstructor().length, 20);
  assert.equal(restored.instructorHistory().length, 21);
  const afterRestart = createOnlineQuestions(file, "lecture");
  assert.equal(
    afterRestart.instructorHistory().filter((q) => q.answeredAt).length,
    1,
  );
  assert.equal(afterRestart.forInstructor().length, 20);
});

test("completion is limited to forwarded professor questions and a withdrawn selection cannot be completed", () => {
  const store = createOnlineQuestions();
  const practice = store.create(owner, "실습 질문", 12).question;
  const question = professorQuestion(store);
  assert.equal(store.completeProfessor(practice.id, 0).status, 409);
  assert.equal(store.completeProfessor(question.id, 0).status, 409);
  store.present(question.id, true, 0);
  store.present(question.id, false, 1);
  assert.equal(store.completeProfessor(question.id, 1).status, 409);
  store.present(question.id, true, 2);
  assert.equal(store.completeProfessor(question.id, 1).status, 409);
  assert.equal(store.completeProfessor(question.id, 3).status, 200);
  assert.equal(store.completeProfessor(question.id, 3).replayed, true);
  assert.equal(store.replyCount(owner), 1);
  assert.equal(store.forInstructor().length, 0);
  assert.equal(
    store.instructorHistory()[0].answeredAt,
    store.forStudent(owner)[0].answeredAt,
  );
});

test("HTTP tag edits and professor selection update dashboard and instructor sockets with role separation", async (t) => {
  const server = createLectureServer({
    instructorAccessCode: "instructor-test",
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const client = makeClient(t, base);
  const dashboard = await client.dashboard();
  const student = { seatId: "seat-12", clientId: randomUUID() };
  assert.equal((await client.post("student/connect", student)).status, 200);
  const practice = (
    await client.post("student/questions/send", {
      ...student,
      kind: "question",
      text: "실습 질문",
    })
  ).data.question;
  const professor = (
    await client.post("student/questions/send", {
      ...student,
      kind: "professor",
      anonymous: true,
      text: "교수님께 전달할 질문",
    })
  ).data.question;
  const tagsChanged = once(dashboard, "question-tags", {
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(
    (
      await client.post("dashboard/questions/tags", {
        id: practice.id,
        tags: ["환경 설정"],
        expectedRevision: 0,
      })
    ).status,
    200,
  );
  assert.deepEqual((await tagsChanged)[0], ["환경 설정"]);
  assert.equal(
    (
      await client.post("student/questions/tags", {
        ...student,
        id: practice.id,
        tags: ["권한 없음"],
        expectedRevision: 1,
      })
    ).status,
    400,
  );

  const origin = "chrome-extension://" + "a".repeat(32);
  const login = await fetch(base + "/api/instructor/login", {
    method: "POST",
    headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ accessCode: "instructor-test" }),
  });
  assert.equal(login.status, 200);
  const { token } = await login.json();
  const socket = new WebSocket(
    base.replace("http:", "ws:") + "/api/instructor/socket",
    ["lct-instructor", token],
    { headers: { origin } },
  );
  t.after(() => socket.terminate());
  const initial = once(socket, "message", {
    signal: AbortSignal.timeout(3000),
  });
  assert.deepEqual(JSON.parse((await initial)[0].toString()).questions, []);
  const selected = once(socket, "message", {
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(
    (
      await client.post("dashboard/questions/present", {
        id: professor.id,
        presented: true,
        expectedRevision: 0,
      })
    ).status,
    200,
  );
  const snapshot = JSON.parse((await selected)[0].toString());
  assert.deepEqual(
    snapshot.questions.map(({ text }) => text),
    [professor.text],
  );
  assert.deepEqual(Object.keys(snapshot.questions[0]).sort(), [
    "id",
    "presentedAt",
    "text",
  ]);
  assert.equal(
    (
      await client.post("dashboard/questions/answer", {
        id: professor.id,
        text: "제거된 답변 기능",
      })
    ).status,
    409,
  );
  const httpSnapshot = await (
    await fetch(base + "/api/instructor/signals", {
      headers: { origin, Authorization: "Bearer " + token },
    })
  ).json();
  assert.deepEqual(httpSnapshot.questions, snapshot.questions);
  const cleared = once(socket, "message", {
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(
    (
      await client.post("dashboard/questions/present", {
        id: professor.id,
        presented: false,
        expectedRevision: 1,
      })
    ).status,
    200,
  );
  assert.deepEqual(JSON.parse((await cleared)[0].toString()).questions, []);
  const complete = (body, extraHeaders = {}) =>
    fetch(base + "/api/instructor/questions/complete", {
      method: "POST",
      headers: {
        origin,
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
  assert.equal(
    (await complete({ id: professor.id, expectedRevision: 1 })).status,
    409,
  );
  assert.equal(
    (await complete({ id: practice.id, expectedRevision: 0 })).status,
    409,
  );
  assert.equal(
    (
      await complete(
        { id: professor.id, expectedRevision: 1 },
        { Authorization: "Bearer invalid" },
      )
    ).status,
    401,
  );
  assert.equal(
    (
      await complete(
        { id: professor.id, expectedRevision: 1 },
        { origin: "https://example.com" },
      )
    ).status,
    403,
  );
  const shownAgain = once(socket, "message", {
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(
    (
      await client.post("dashboard/questions/present", {
        id: professor.id,
        presented: true,
        expectedRevision: 2,
      })
    ).status,
    200,
  );
  await shownAgain;
  const completedSignal = once(socket, "message", {
    signal: AbortSignal.timeout(3000),
  });
  assert.equal(
    (await complete({ id: professor.id, expectedRevision: 3 })).status,
    200,
  );
  assert.deepEqual(
    JSON.parse((await completedSignal)[0].toString()).questions,
    [],
  );
  const history = await (
    await fetch(base + "/api/instructor/questions", {
      headers: { origin, Authorization: "Bearer " + token },
    })
  ).json();
  assert.equal(history.questions.length, 1);
  assert.equal(history.questions[0].id, professor.id);
  assert.ok(history.questions[0].answeredAt);
  assert.equal(history.questions[0].seatId, undefined);
  assert.equal(
    (await complete({ id: professor.id, expectedRevision: 3 })).status,
    200,
  );
  const own = (
    await client.post("student/questions/list", student)
  ).data.questions.find((q) => q.id === professor.id);
  assert.equal(own.answeredAt, history.questions[0].answeredAt);
  assert.equal(own.answer, null);
});
