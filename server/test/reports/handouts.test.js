import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHandoutsHandler } from "../../src/http/handouts.js";
import { createLectureServer } from "../../test-support/studentAuth.js";
import { tunnelRequest } from "../../test-support/tunnelRequest.js";

const SUBMISSION = "s".repeat(32);
const EVALUATION = "e".repeat(32);

const listen = async (t, server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams?.();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
};

// 리포트 기능을 대신하는 서버
async function setup(t, answer) {
  const seen = [];
  const feature = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    seen.push({ url: request.url, body: JSON.parse(Buffer.concat(chunks)) });
    answer(response);
  });
  const port = await listen(t, feature);
  return { seen, port };
}

async function startService(t, port, options = {}) {
  process.env.REPORT_SCREEN_PORT = port;
  const server = createLectureServer(options);
  delete process.env.REPORT_SCREEN_PORT;
  return `http://127.0.0.1:${await listen(t, server)}`;
}

const press = (base, body) =>
  fetch(`${base}/handouts`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

const pdf = (response) => {
  response.writeHead(200, {
    "Content-Type": "application/pdf",
    "Content-Disposition": "attachment; filename*=UTF-8''a.pdf",
  });
  response.end("%PDF");
};

test("a learner downloads the handout through a temporary address", async (t) => {
  const { seen, port } = await setup(t, pdf);
  const base = await startService(t, port);
  const answer = await press(base, {
    submission: SUBMISSION,
    evaluation: EVALUATION,
  });
  const { path } = await answer.json();
  assert.match(path, /^\/handouts\/[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(seen, [
    {
      url: "/handout",
      body: { submission: SUBMISSION, evaluation: EVALUATION },
    },
  ]);
  // 온라인 수강생은 터널 주소로 접속한다.
  const file = await tunnelRequest(base + path, {
    headers: {
      Host: "dslab-teaching-assistant.com",
      "X-Forwarded-Proto": "https",
    },
  });
  assert.equal(file.status, 200);
  const again = await fetch(base + path);
  assert.equal(await again.text(), "%PDF");
  assert.match(again.headers.get("content-disposition"), /a\.pdf/);
  assert.equal(again.headers.get("cache-control"), "no-store");

  // 다시 누르면 이전 주소는 사용할 수 없다.
  await press(base, { submission: "", evaluation: EVALUATION });
  assert.equal((await fetch(base + path)).status, 404);
  assert.equal(seen[1].body.submission, "");
});

test("only a submitted post survey opens the handout", async (t) => {
  const { seen, port } = await setup(t, (response) => {
    response.writeHead(403, { "Content-Type": "application/json" });
    response.end('{"error":"기간이 지났습니다."}');
  });
  const base = await startService(t, port);
  const missing = await press(base, { submission: SUBMISSION });
  assert.equal(missing.status, 403);
  assert.match((await missing.json()).error, /먼저 참여/);
  assert.equal(seen.length, 0);

  const late = await press(base, { evaluation: EVALUATION });
  assert.equal(late.status, 403);
  assert.equal((await late.json()).error, "기간이 지났습니다.");
  assert.equal((await fetch(`${base}/handouts/guess`)).status, 404);
  assert.equal((await fetch(`${base}/handouts`)).status, 404);
  const large = await press(base, { evaluation: "x".repeat(2000) });
  assert.equal(large.status, 413);
});

test("report feature errors do not reach the learner", async (t) => {
  const { port } = await setup(t, (response) => {
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end('{"error":"C:/internal/path"}');
  });
  for (const target of [port, 1]) {
    const base = await startService(t, target);
    const answer = await press(base, { evaluation: EVALUATION });
    assert.equal(answer.status, 503);
    assert.match((await answer.json()).error, /잠시 후 다시/);
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
  }
});

test("the temporary address expires", async (t) => {
  const { port } = await setup(t, pdf);
  const handler = createHandoutsHandler({ port, linkLifetimeMs: 30 });
  const server = createServer((request, response) =>
    handler(
      request,
      response,
      new URL(request.url, "http://localhost").pathname,
    ),
  );
  const base = `http://127.0.0.1:${await listen(t, server)}`;
  const { path } = await (await press(base, { evaluation: EVALUATION })).json();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal((await fetch(base + path)).status, 404);
});

test("tunnel handout rate limit isolates students by CF-Connecting-IP", async (t) => {
  const { port } = await setup(t, pdf);
  const base = await startService(t, port);
  for (let i = 1; i <= 35; i++) {
    const answer = await tunnelRequest(`${base}/handouts`, {
      method: "POST",
      headers: {
        Host: "dslab-teaching-assistant.com",
        "X-Forwarded-Proto": "https",
        "CF-Connecting-IP": `203.0.113.${i}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        submission: SUBMISSION,
        evaluation: `${String(i).padStart(2, "0")}${"e".repeat(30)}`,
      }),
    });
    assert.equal(answer.status, 200);
  }
});

test("classroom NAT allows distinct learners while throttling repeated single-evaluation abuse", async (t) => {
  const { port } = await setup(t, pdf);
  const base = await startService(t, port);
  // 현장 강의장 공용 NAT(동일 CF-Connecting-IP)에서 서로 다른 수강생 40명이 동시 요청해도 허용된다.
  for (let i = 1; i <= 40; i++) {
    const answer = await tunnelRequest(`${base}/handouts`, {
      method: "POST",
      headers: {
        Host: "dslab-teaching-assistant.com",
        "X-Forwarded-Proto": "https",
        "CF-Connecting-IP": "198.51.100.10",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        submission: SUBMISSION,
        evaluation: `nat${String(i).padStart(3, "0")}${"e".repeat(26)}`,
      }),
    });
    assert.equal(answer.status, 200);
  }
  // 동일 evaluation ID의 반복 과다 요청은 429와 Retry-After로 제한한다.
  const abusedEvaluation = "a".repeat(32);
  for (let i = 0; i < 10; i++) {
    const ok = await press(base, { evaluation: abusedEvaluation });
    assert.equal(ok.status, 200);
  }
  const throttled = await press(base, { evaluation: abusedEvaluation });
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get("retry-after")) >= 1);
});

test("closing handout handler cancels pending PDF transfer without an error log", async (t) => {
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const { port } = await setup(t, (response) => {
    response.writeHead(200, { "Content-Type": "application/pdf" });
    response.once("close", cancelled.resolve);
    response.write("%PDF");
    started.resolve();
  });
  const errors = [];
  const handler = createHandoutsHandler({
    port,
    onError: (error) => errors.push(error),
  });
  const server = createServer((request, response) =>
    handler(
      request,
      response,
      new URL(request.url, "http://localhost").pathname,
    ),
  );
  const base = `http://127.0.0.1:${await listen(t, server)}`;
  const request = press(base, { evaluation: EVALUATION });
  await started.promise;
  handler.close();
  assert.equal((await request).status, 503);
  await cancelled.promise;
  assert.equal(errors.length, 0);
  assert.equal((await press(base, { evaluation: EVALUATION })).status, 503);
});

const pressForm = (base, fields) =>
  fetch(`${base}/handouts`, {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams(fields),
  });

test("the post survey completion page downloads the same handout", async (t) => {
  const { seen, port } = await setup(t, pdf);
  const folder = await mkdtemp(join(tmpdir(), "lct-handout-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const base = await startService(t, port, {
    surveyEnabled: true,
    surveyDatabase: join(folder, "responses.jsonl"),
  });
  const page = await (
    await fetch(
      `${base}/surveys/ai-agents/evaluation/thanks?submission_id=${EVALUATION}&survey_id=${SUBMISSION}`,
    )
  ).text();
  assert.match(page, /action="\/handouts"/);
  assert.match(page, /강의 추가 자료 다운받기/);
  const fields = Object.fromEntries(
    [...page.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map(
      ([, name, value]) => [name, value],
    ),
  );
  const answer = await pressForm(base, fields);
  assert.equal(answer.status, 303);
  assert.deepEqual(seen[0].body, {
    submission: SUBMISSION,
    evaluation: EVALUATION,
  });
  const file = await fetch(base + answer.headers.get("location"));
  assert.equal(await file.text(), "%PDF");
});

test("the completion page explains a refused download and keeps the button", async (t) => {
  const { port } = await setup(t, (response) => {
    response.writeHead(403, { "Content-Type": "application/json" });
    response.end('{"error":"기간이 <b>지났습니다."}');
  });
  const base = await startService(t, port);
  const answer = await pressForm(base, {
    course: "ai-agents",
    evaluation: EVALUATION,
  });
  const page = await answer.text();
  assert.equal(answer.status, 403);
  assert.match(page, /기간이 &lt;b&gt;지났습니다\./);
  assert.match(page, /강의 추가 자료 다운받기/);
  assert.match(page, /href="\/surveys\/ai-agents\/styles\.css"/);
  const unknown = await pressForm(base, {
    course: "missing",
    evaluation: EVALUATION,
  });
  assert.equal(unknown.status, 400);
});
