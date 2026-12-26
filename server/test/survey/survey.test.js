import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleSurvey } from "../../src/survey/app.js";
import { COURSES, evaluationQuestions } from "../../src/survey/questions.js";

function fixture(context) {
  const directory = mkdtempSync(join(tmpdir(), "lct-survey-node-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const database = join(directory, "responses.jsonl");
  const course = COURSES[0];
  function request(
    path,
    { admin = false, form, origin = "", method = form ? "POST" : "GET" } = {},
  ) {
    return handleSurvey({
      database,
      course: admin ? null : course.slug,
      prefix: admin ? "/survey-admin" : "/surveys/" + course.slug,
      path,
      method,
      body: Buffer.from(form ? new URLSearchParams(form).toString() : ""),
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        host: "localhost",
        origin,
      },
    });
  }
  return { database, request, course };
}

function answersFrom(page, questions, additional = {}) {
  const html = page.body.toString();
  const submissionId = /name="submission_id" value="([^"]*)"/.exec(html)[1];
  const surveyRound =
    /name="survey_round" value="([^"]*)"/.exec(html)?.[1] ?? "1";
  return {
    submission_id: submissionId,
    survey_round: surveyRound,
    seat: "12",
    ...Object.fromEntries(
      questions
        .filter((question) => question.options.length)
        .map((question) => [question.key, "0"]),
    ),
    ...additional,
  };
}

test("survey routes, styles and seat prefill remain unchanged", (context) => {
  const { request } = fixture(context);
  for (const [path, admin, status, marker] of [
    ["/", false, 200, "submission_id"],
    ["/survey", false, 200, "submission_id"],
    ["/evaluation", false, 200, "/evaluation/start"],
    ["/styles.css", false, 200, ".survey-layout"],
    ["/admin", true, 200, "site-header"],
    ["/admin/seats", true, 200, "site-header"],
    ["/styles.css", true, 200, ".result-card"],
    ["/missing", false, 404, "message-panel"],
  ]) {
    const result = request(path, { admin });
    assert.equal(result.status, status);
    assert.ok(result.body.toString().includes(marker));
    if (!admin && path !== "/styles.css") {
      assert.doesNotMatch(result.body.toString(), /site-header|강의 안내|landing-hero/);
    }
  }
  for (const [query, seat] of [
    ["", ""],
    ["?seat=12", "12"],
    ["?seat=12&seat=13", ""],
    ["?seat=%3Cscript%3E", ""],
  ]) {
    assert.equal(
      /name="seat"[^>]*value="([^"]*)"/.exec(
        request("/survey" + query).body.toString(),
      )[1],
      seat,
    );
  }
});

test("optional industry and job dropdowns support custom answers only before class", (context) => {
  const { request, course } = fixture(context);
  const pre = request("/survey");
  const post = request("/evaluation/start", { form: { seat: "12" } });
  for (const key of ["industry", "job"]) {
    assert.ok(pre.body.toString().includes(`<select name="${key}"`));
    assert.ok(!post.body.toString().includes(`name="${key}"`));
  }
  const form = answersFrom(pre, course.questions, {
    industry: "other",
    job: "5",
    job_other: "ignored",
  });
  const incomplete = request("/survey", { form });
  assert.equal(incomplete.status, 400);
  assert.match(incomplete.body.toString(), /value="other" selected/);
  assert.match(incomplete.body.toString(), /value="5" selected>AI·개발·데이터/);
  form.industry_other = "연구 <센터>";
  assert.equal(request("/survey", { form }).status, 303);
  const skipped = answersFrom(request("/survey"), course.questions, {
    industry: "",
    job: "",
  });
  assert.equal(request("/survey", { form: skipped }).status, 303);
  const base = "/admin/" + course.slug;
  const summary = request(base, { admin: true }).body.toString();
  assert.match(summary, /기타\(직접 입력\)<\/span><strong>1건 · 50%/);
  assert.match(summary, /미응답<\/span><strong>1건 · 50%/);
  const seats = "/admin/seats/" + course.slug;
  assert.match(request(seats, { admin: true }).body.toString(), /연구 &lt;센터&gt;/);
  for (const path of [base, seats]) {
    const csv = request(path + "/csv", { admin: true }).body.toString();
    assert.match(csv, /연구 <센터>/);
    assert.match(csv, /AI·개발·데이터/);
    assert.doesNotMatch(csv, /ignored/);
  }
});

test("JSONL responses remain readable; submission retry and reset preserve policy", (context) => {
  const { database, request, course } = fixture(context);
  const responsesFile = database.replace(/\.jsonl$/, ".responses.jsonl");
  writeFileSync(
    responsesFile,
    JSON.stringify({
      submissionId: "legacy",
      course: course.slug,
      submittedAt: "2026-01-01T12:00:00+09:00",
      surveyRound: "1",
      answers: { seat: "77", pace: "기존 응답" },
    }) + "\n",
    "utf8",
  );
  assert.match(
    request("/admin/" + course.slug + "/csv", { admin: true }).body.toString(),
    /77/,
  );
  const form = answersFrom(request("/survey"), course.questions);
  assert.equal(request("/survey", { form }).status, 303);
  assert.equal(request("/survey", { form }).status, 303);
  assert.match(
    request("/admin/" + course.slug, { admin: true }).body.toString(),
    /응답 2건/,
  );
  const resetUrl = "/admin/" + course.slug + "/reset";
  assert.equal(
    request(resetUrl, {
      admin: true,
      form: { reset_version: "1" },
      origin: "https://evil.example",
    }).status,
    403,
  );
  assert.equal(
    request(resetUrl, { admin: true, form: { reset_version: "1" } }).status,
    303,
  );
  assert.equal(
    request(resetUrl, { admin: true, form: { reset_version: "1" } }).status,
    409,
  );
  assert.equal(request("/survey", { form }).status, 409);
  assert.match(
    request("/admin/" + course.slug, { admin: true }).body.toString(),
    /응답 0건/,
  );
});

test("evaluation intake, report, seat results and CSV retain validation and escaping", (context) => {
  const { request, course } = fixture(context);
  const base = "/admin/evaluations/" + course.slug;
  const form = answersFrom(
    request("/evaluation/start", { form: { seat: "12" } }),
    evaluationQuestions(course),
    { helpful: "<script>alert(1)</script>", improvement: "=1+1" },
  );
  assert.equal(request("/evaluation", { form }).status, 303);
  assert.equal(
    request(base + "/status?date=all", {
      admin: true,
      form: { state: "close" },
    }).status,
    303,
  );
  assert.equal(request("/evaluation").status, 403);
  assert.equal(
    request("/evaluation", { form: { ...form, submission_id: "a".repeat(32) } })
      .status,
    403,
  );
  const report = request(base + "/report?date=all", { admin: true });
  assert.match(report.body.toString(), /핵심 요약/);
  assert.match(report.body.toString(), /&lt;script&gt;/);
  assert.doesNotMatch(report.body.toString(), /<script>/);
  assert.match(
    request(base + "/csv?date=all", { admin: true }).body.toString(),
    /'=1\+1/,
  );
  const seats = request("/admin/seats/" + course.slug + "?date=all&seat=12", {
    admin: true,
  });
  assert.match(seats.body.toString(), /좌석 12/);
  assert.equal(request(base + "?date=2026-02-30", { admin: true }).status, 400);
  assert.equal(
    request(base + "/status?date=all", { admin: true, form: { state: "open" } })
      .status,
    303,
  );
  assert.equal(request("/evaluation").status, 200);
});

test("extension survey completion requires a stored submission for each phase", (context) => {
  const { request, course } = fixture(context);
  const preId = "a".repeat(32);
  const postId = "b".repeat(32);
  const status = (phase, id) => JSON.parse(request(`/${phase}/status?submission_id=${id}`).body.toString()).completed;
  const prePage = request(`/survey?seat=12&submission_id=${preId}`);
  assert.equal(status("survey", preId), false);
  assert.equal(request("/survey", { form: answersFrom(prePage, course.questions) }).status, 303);
  assert.equal(status("survey", preId), true);
  assert.equal(status("evaluation", postId), false);
  const postPage = request("/evaluation/start", { form: { seat: "12", submission_id: postId } });
  assert.equal(request("/evaluation", { form: answersFrom(postPage, evaluationQuestions(course)) }).status, 303);
  assert.equal(status("evaluation", postId), true);
  assert.equal(status("evaluation", preId), false);
});
