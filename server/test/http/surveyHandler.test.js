import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSurveyHandler } from "../../src/http/survey.js";
import { createRequestSlotLimiter } from "../../src/http/concurrencyLimit.js";
import { openSurveyStore } from "../../src/survey/database.js";
import { COURSE_BY_SLUG } from "../../src/survey/questions.js";

test("survey handler preserves routing and Node.js survey responses", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lct-survey-"));
  const handler = createSurveyHandler({
    database: join(directory, "survey.jsonl"),
  });
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, "http://localhost").pathname;
    void handler(request, response, pathname, false);
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const surveyUrl = `${baseUrl}/surveys/data-intelligence/survey?seat=12`;
    const response = await fetch(surveyUrl);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /name="seat"[^>]*value="12"/);
    const head = await fetch(surveyUrl, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal(
      (await fetch(`${baseUrl}/surveys/unknown/survey`)).status,
      404,
    );
    assert.equal((await fetch(surveyUrl, { method: "PUT" })).status, 405);
    handler.close();
    assert.equal((await fetch(surveyUrl)).status, 503);
  } finally {
    handler.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("survey handler serializes concurrent submissions without lock failures or duplicates", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lct-survey-concurrent-"));
  const database = join(directory, "survey.jsonl");
  const handler = createSurveyHandler({ database });
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, "http://localhost").pathname;
    void handler(request, response, pathname, false);
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const submit = async (seat, submissionId) => {
      const course = COURSE_BY_SLUG.get("ai-agents");
      const form = new URLSearchParams({
        seat: String(seat),
        seat_area: "onsite",
        submission_id: submissionId,
        survey_round: "1",
        ...Object.fromEntries(
          course.questions
            .filter(({ options }) => options.length)
            .map(({ key }) => [key, "0"]),
        ),
      });
      const response = await fetch(`${baseUrl}/surveys/ai-agents/survey`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: baseUrl,
        },
        body: form,
        redirect: "manual",
      });
      return response.status;
    };
    const ids = Array.from(
      { length: 16 },
      (_, i) => `sub_${String(i).padStart(28, "0")}`,
    );
    // 16건의 신규 제출과 4건의 동일 ID 중복 제출을 동시에 전송한다.
    const statuses = await Promise.all([
      ...ids.map((id, i) => submit(i + 1, id)),
      ...ids.slice(0, 4).map((id, i) => submit(i + 1, id)),
    ]);
    assert.ok(statuses.every((status) => status === 303));
    const store = openSurveyStore(database);
    try {
      const counts = store.countsByCourse("responses");
      assert.equal(counts["ai-agents"], 16);
    } finally {
      store.close();
    }
  } finally {
    handler.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("request slot limiter immediately rejects already-destroyed responses", async () => {
  const limiter = createRequestSlotLimiter({
    maxActive: 1,
    maxQueued: 1,
    queueTimeoutMs: 5000,
  });
  try {
    assert.equal(await limiter.acquire({ destroyed: false }), true);
    // 이미 연결이 끊긴 응답은 대기 큐 슬롯을 점유하지 않고 즉시 거절된다.
    assert.equal(await limiter.acquire({ destroyed: true }), false);
    const live = { destroyed: false, once() {}, off() {} };
    const queued = limiter.acquire(live);
    limiter.release();
    assert.equal(await queued, true);
    limiter.release();
  } finally {
    limiter.close();
  }
});
