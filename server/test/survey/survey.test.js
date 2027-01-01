import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { handleSurvey } from "../../src/survey/app.js";
import { summarizeParticipation } from "../../src/survey/summary.js";
import { EventEmitter } from "node:events";
import { COURSES, evaluationQuestions } from "../../src/survey/questions.js";
import { createSurveyWorkerPool } from "../../src/http/survey.js";

function fixture(context) {
  const directory = mkdtempSync(join(tmpdir(), "lct-survey-node-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const database = join(directory, "responses.jsonl");
  const course = COURSES[0];
  const firstRun = {
    id: "run-one",
    startedAt: "2026-12-28T00:00:00Z",
    lectureName: course.tag,
  };
  let currentRun = firstRun;
  let seatRosterByRun = new Map();
  const knownRuns = [firstRun];
  function switchRun(run) {
    currentRun = run;
    knownRuns.push(run);
  }
  function request(
    path,
    {
      admin = false,
      form,
      origin = "",
      method = form ? "POST" : "GET",
      readOnlyResults = false,
      seatRoster = null,
    } = {},
  ) {
    return handleSurvey({
      database,
      currentRun,
      knownRuns,
      seatRoster:
        seatRoster ??
        seatRosterByRun.get(
          new URL(path, "http://localhost").searchParams.get("runId") ??
            currentRun.id,
        ) ??
        null,
      readOnlyResults,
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
  return { database, request, course, firstRun, switchRun, seatRosterByRun };
}

function answersFrom(page, questions, additional = {}) {
  const html = page.body.toString();
  const submissionId = /name="submission_id" value="([^"]*)"/.exec(html)[1];
  const surveyRound =
    /name="survey_round" value="([^"]*)"/.exec(html)?.[1] ?? "1";
  return {
    submission_id: submissionId,
    survey_round: surveyRound,
    run_id: /name="run_id" value="([^"]*)"/.exec(html)?.[1] ?? "",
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
    ["/admin/seats", true, 404, "message-panel"],
    ["/styles.css", true, 200, ".result-card"],
    ["/missing", false, 404, "message-panel"],
  ]) {
    const result = request(path, { admin });
    assert.equal(result.status, status);
    assert.ok(result.body.toString().includes(marker));
    if (!admin && path !== "/styles.css") {
      assert.doesNotMatch(
        result.body.toString(),
        /site-header|강의 안내|landing-hero/,
      );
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
  const post = request("/evaluation/start", {
    form: { seat: "12", run_id: "run-one" },
  });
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
  assert.match(
    summary,
    /기타\(직접 입력\)<\/span><p><strong>1건<\/strong> · 50%/,
  );
  assert.match(summary, /미응답<\/span><p><strong>1건<\/strong> · 50%/);
  assert.match(summary, /연구 &lt;센터&gt;/);
  for (const path of [base]) {
    const csv = request(path + "/csv", { admin: true }).body.toString();
    assert.match(csv, /연구 <센터>/);
    assert.match(csv, /AI·개발·데이터/);
    assert.doesNotMatch(csv, /ignored/);
  }
});

test("same-day server runs remain separate and existing responses are preserved", (context) => {
  const { database, request, course, firstRun, switchRun } = fixture(context);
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
  const base = "/admin/" + course.slug;
  assert.match(
    request(base + "/csv?runId=legacy", { admin: true }).body.toString(),
    /77/,
  );
  const firstForm = answersFrom(request("/survey"), course.questions, {
    seat: "12",
  });
  assert.equal(request("/survey", { form: firstForm }).status, 303);
  assert.equal(
    request("/survey", { form: firstForm }).surveyEvent.duplicate,
    true,
  );
  const firstPost = answersFrom(
    request("/evaluation/start", { form: { seat: "12", run_id: firstRun.id } }),
    evaluationQuestions(course),
  );
  assert.equal(request("/evaluation", { form: firstPost }).status, 303);
  switchRun({
    id: "run-two",
    startedAt: "2026-12-28T01:00:00Z",
    lectureName: course.tag,
  });
  assert.equal(request("/survey", { form: firstForm }).status, 409);
  assert.equal(request("/evaluation", { form: firstPost }).status, 409);
  const currentView = request(base, { admin: true }).body.toString();
  assert.match(currentView, /run-one/);
  assert.match(currentView, /run-two/);
  assert.match(currentView, /기존 응답 \(실행 정보 없음\)/);
  const status = JSON.parse(
    request(`/survey/status?submission_id=${firstForm.submission_id}`).body,
  );
  assert.equal(status.completed, false);
  const query = (phase, runId) =>
    request(`/?phase=${phase}&runId=${runId}&course=${course.slug}`, {
      admin: true,
      readOnlyResults: true,
    });
  assert.equal(JSON.parse(query("survey", "run-two").body).count, 0);
  assert.equal(query("survey", "run-one").status, 400);
  assert.equal(query("evaluation", "run-one").status, 400);
  assert.equal(JSON.parse(query("evaluation", "run-two").body).count, 0);
  const secondForm = answersFrom(request("/survey"), course.questions, {
    seat: "99",
  });
  assert.equal(request("/survey", { form: secondForm }).status, 303);
  const currentResults = JSON.parse(query("survey", "run-two").body);
  assert.equal(currentResults.count, 1);
  assert.deepEqual(
    currentResults.runs.map((run) => run.id),
    ["run-two"],
  );
  assert.equal(query("survey", "legacy").status, 400);
  assert.match(
    request(base + "/csv?runId=run-one", { admin: true }).body.toString(),
    /12/,
  );
  assert.doesNotMatch(
    request(base + "/csv?runId=run-one", { admin: true }).body.toString(),
    /99/,
  );
  assert.equal(request(base + "?runId=invalid", { admin: true }).status, 400);
  assert.equal(
    request(base + "?runId=run-one&runId=run-two", { admin: true }).status,
    400,
  );
  assert.equal(request(base + "/reset", { admin: true }).status, 404);
  assert.equal(
    request(base + "/reset", { admin: true, form: { reset_version: "1" } })
      .status,
    404,
  );
});

test("evaluation intake, results and CSV retain validation and escaping", (context) => {
  const { request, course } = fixture(context);
  const base = "/admin/evaluations/" + course.slug;
  const form = answersFrom(
    request("/evaluation/start", { form: { seat: "12", run_id: "run-one" } }),
    evaluationQuestions(course),
    { helpful: "<script>alert(1)</script>", improvement: "=1+1" },
  );
  assert.equal(request("/evaluation", { form }).status, 303);
  assert.equal(
    request(base + "/status?runId=run-one", {
      admin: true,
      form: { state: "close", run_id: "run-one" },
    }).status,
    303,
  );
  assert.equal(request("/evaluation").status, 403);
  assert.equal(
    request("/evaluation", { form: { ...form, submission_id: "a".repeat(32) } })
      .status,
    403,
  );
  assert.equal(
    request(base + "/report?runId=run-one", { admin: true }).status,
    404,
  );
  const report = request(base + "?runId=run-one", { admin: true });
  assert.match(report.body.toString(), /제출 응답/);
  assert.match(report.body.toString(), /&lt;script&gt;/);
  assert.doesNotMatch(report.body.toString(), /<script>/);
  assert.match(
    request(base + "/csv?runId=run-one", { admin: true }).body.toString(),
    /'=1\+1/,
  );
  assert.equal(request(base + "?runId=unknown", { admin: true }).status, 400);
  assert.equal(
    request(base + "/status?runId=run-one", {
      admin: true,
      form: { state: "open", run_id: "run-one" },
    }).status,
    303,
  );
  assert.equal(request("/evaluation").status, 200);
});

test("extension survey completion requires a stored submission for each phase", (context) => {
  const { request, course } = fixture(context);
  const preId = "a".repeat(32);
  const postId = "b".repeat(32);
  const status = (phase, id) =>
    JSON.parse(request(`/${phase}/status?submission_id=${id}`).body.toString())
      .completed;
  const prePage = request(`/survey?seat=12&submission_id=${preId}`);
  assert.equal(status("survey", preId), false);
  assert.equal(
    request("/survey", { form: answersFrom(prePage, course.questions) }).status,
    303,
  );
  assert.equal(status("survey", preId), true);
  assert.equal(status("evaluation", postId), false);
  const postPage = request("/evaluation/start", {
    form: { seat: "12", submission_id: postId, run_id: "run-one" },
  });
  assert.equal(
    request("/evaluation", {
      form: answersFrom(postPage, evaluationQuestions(course)),
    }).status,
    303,
  );
  assert.equal(status("evaluation", postId), true);
  assert.equal(status("evaluation", preId), false);
});

test("survey actions emit scoped realtime event metadata without exposing it in HTTP responses", (context) => {
  const { request, course } = fixture(context);
  const preId = "c".repeat(32);
  const prePage = request(`/survey?seat=7&submission_id=${preId}`);
  const first = request("/survey", {
    form: answersFrom(prePage, course.questions),
  });
  assert.equal(first.status, 303);
  assert.deepEqual(first.surveyEvent, {
    type: "submitted",
    kind: "survey",
    course: course.slug,
    submissionId: preId,
    duplicate: false,
  });
  const duplicate = request("/survey", {
    form: answersFrom(prePage, course.questions),
  });
  assert.equal(duplicate.surveyEvent.duplicate, true);
  assert.equal(duplicate.surveyEvent.submissionId, preId);

  const toggle = request(
    `/admin/evaluations/${course.slug}/status?runId=run-one`,
    {
      admin: true,
      form: { state: "open", run_id: "run-one" },
    },
  );
  assert.deepEqual(toggle.surveyEvent, {
    type: "intake-changed",
    kind: "evaluation",
    course: course.slug,
    open: true,
  });
});

test("dashboard selects named courses and instructor results are live and current-only without PDF delivery", (context) => {
  const { request, course, switchRun, seatRosterByRun } = fixture(context);
  seatRosterByRun.set("run-one", [
    { seatId: "seat-12", seatNumber: 12 },
    { seatId: "online-12", seatNumber: 12 },
    { seatId: "seat-13", seatNumber: 13 },
  ]);
  const instructor = (path) =>
    request(path, { admin: true, readOnlyResults: true });
  const results = (phase) => JSON.parse(instructor(`/?phase=${phase}`).body);
  const pre = "/admin/" + course.slug;
  const post = "/admin/evaluations/" + course.slug;
  assert.equal(results("survey").count, 0);
  assert.equal(results("survey").participation.total, 3);
  assert.equal(
    request("/survey", {
      form: answersFrom(request("/survey?seat_area=onsite"), course.questions, {
        seat_area: "onsite",
      }),
    }).status,
    303,
  );
  assert.equal(
    request("/evaluation", {
      form: answersFrom(
        request("/evaluation/start", {
          form: { seat: "0012", seat_area: "online", run_id: "run-one" },
        }),
        evaluationQuestions(course),
        { helpful: "한글 의견", seat: "0012", seat_area: "online" },
      ),
    }).status,
    303,
  );
  for (const phase of ["survey", "evaluation"]) {
    const result = results(phase);
    assert.equal(result.count, 1);
    assert.deepEqual(result.participation, {
      total: 3,
      participated: 1,
      rate: 33.3,
      unmatched: 0,
    });
  }
  const adminHtml = request(pre, { admin: true }).body.toString();
  for (const title of ["데이터 인텔리전스", "AI 에이전트", "ChatGPT 활용"])
    assert.ok(adminHtml.includes(title));
  assert.match(adminHtml, /33\.3<small>%<\/small>/);
  assert.match(adminHtml, /참여 1 \/ 전체 3좌석/);
  assert.equal(adminHtml.match(/class="result-donut"/g)?.length, 2);
  assert.equal(adminHtml.match(/class="result-bars"/g)?.length, 5);
  const evaluationHtml = request(post, { admin: true }).body.toString();
  assert.doesNotMatch(evaluationHtml, /class="result-donut"/);
  assert.equal(evaluationHtml.match(/class="result-bars"/g)?.length, 5);
  assert.match(evaluationHtml, /class="result-bar"[^>]*>.*?width="100%"/);
  assert.doesNotMatch(
    adminHtml,
    /강사에게 보내기|보고서 보기|CSV 다운로드|<progress/,
  );
  for (const base of [pre, post])
    assert.equal(
      request(base + "/send?runId=run-one", {
        admin: true,
        form: { run_id: "run-one" },
      }).status,
      404,
    );
  assert.equal(instructor("/reports").status, 404);
  assert.equal(instructor("/reports/old-id").status, 404);

  switchRun({
    id: "run-two",
    startedAt: "2026-12-28T01:00:00Z",
    lectureName: course.tag,
  });
  seatRosterByRun.set("run-two", [{ seatId: "seat-1", seatNumber: 1 }]);
  for (const phase of ["survey", "evaluation"]) {
    const result = results(phase);
    assert.equal(result.count, 0);
    assert.equal(result.participation.total, 1);
    assert.equal(result.participation.rate, 0);
    assert.deepEqual(
      result.runs.map((run) => run.id),
      ["run-two"],
    );
    assert.equal(instructor(`/?phase=${phase}&runId=run-one`).status, 400);
  }
  assert.match(
    request(pre + "?runId=run-one", { admin: true }).body.toString(),
    /참여 1 \/ 전체 3좌석/,
  );
});

test("participation counts matched distinct seat IDs, not submissions or overlapping display numbers", () => {
  const seatRoster = [
    { seatId: "seat-1", seatNumber: 1 },
    { seatId: "online-1", seatNumber: 1 },
    { seatId: "seat-2", seatNumber: 2 },
    { seatId: "seat-1", seatNumber: 1 },
  ];
  const rows = [
    ["", { seat: "1", seat_area: "onsite" }],
    ["", { seat: "01", seat_area: "onsite" }],
    ["", { seat: "0001", seat_area: "online" }],
    ["", { seat: "1" }],
    ["", { seat: "99" }],
  ];
  assert.deepEqual(summarizeParticipation(rows, seatRoster), {
    total: 3,
    participated: 2,
    rate: 66.7,
    unmatched: 2,
  });
  assert.deepEqual(summarizeParticipation([["", { seat: "2" }]], seatRoster), {
    total: 3,
    participated: 1,
    rate: 33.3,
    unmatched: 0,
  });
  assert.deepEqual(summarizeParticipation([], seatRoster), {
    total: 3,
    participated: 0,
    rate: 0,
    unmatched: 0,
  });
  assert.deepEqual(summarizeParticipation([], []), {
    total: 0,
    participated: 0,
    rate: null,
    unmatched: 0,
  });
  assert.deepEqual(summarizeParticipation(rows, null), {
    total: null,
    participated: null,
    rate: null,
    unmatched: null,
  });
});

test("survey worker pool evicts idle workers on unexpected error or exit without crashing", async () => {
  const created = [];
  const createWorker = () => {
    const worker = new EventEmitter();
    worker.terminated = false;
    worker.refCount = 0;
    worker.ref = () => {
      worker.refCount++;
    };
    worker.unref = () => {
      worker.refCount--;
    };
    worker.terminate = async () => {
      worker.terminated = true;
    };
    worker.postMessage = (packet) => {
      queueMicrotask(() => {
        worker.emit("message", {
          type: "lct:worker-result",
          result: { ok: true, result: { echoed: packet.id } },
        });
      });
    };
    created.push(worker);
    return worker;
  };
  const pool = createSurveyWorkerPool({ createWorker });
  try {
    assert.deepEqual(await pool.run({ id: 1 }), { echoed: 1 });
    assert.equal(created.length, 1);

    // Idle worker emits an unexpected error: must not throw unhandled error and must be evicted
    created[0].emit("error", new Error("idle worker crash"));
    assert.equal(created[0].terminated, true);

    assert.deepEqual(await pool.run({ id: 2 }), { echoed: 2 });
    assert.equal(created.length, 2);

    // Idle worker exits unexpectedly: must be evicted before next acquire
    created[1].emit("exit", 1);
    assert.equal(created[1].terminated, true);

    assert.deepEqual(await pool.run({ id: 3 }), { echoed: 3 });
    assert.equal(created.length, 3);
  } finally {
    pool.close();
  }
  assert.equal(created[2].terminated, true);
});

test("online learners answer with four phone digits and keep the pre survey for the handout", (context) => {
  const { request, course } = fixture(context);
  const open = request("/survey").body.toString();
  assert.match(open, /온라인 수강생은 좌석 번호 대신 휴대전화 번호 끝 4자리/);
  const online = request("/survey?seat_area=online&seat=0012");
  assert.match(online.body.toString(), /name="seat"[^>]+value="0012"/);
  const submit = (seat) =>
    request("/survey", {
      form: answersFrom(request("/survey?seat_area=online"), course.questions, {
        seat,
        seat_area: "online",
      }),
    }).status;
  for (const seat of ["12", "12345", "12a4"]) assert.equal(submit(seat), 400);
  assert.equal(submit("0000"), 303);
  assert.equal(submit("1234-2"), 303);

  const surveyId = "s".repeat(32);
  const entry = request(
    `/evaluation?seat_area=online&seat=0012&survey_id=${surveyId}`,
  ).body.toString();
  assert.match(entry, new RegExp(`name="survey_id" value="${surveyId}"`));
  const page = request("/evaluation/start", {
    form: {
      seat: "0012",
      seat_area: "online",
      run_id: "run-one",
      survey_id: surveyId,
    },
  });
  const form = answersFrom(page, evaluationQuestions(course), {
    seat: "0012",
    seat_area: "online",
    survey_id: surveyId,
  });
  const sent = request("/evaluation", { form });
  assert.equal(sent.status, 303);
  const location = sent.headers.Location;
  assert.match(location, new RegExp(`submission_id=${form.submission_id}`));
  assert.match(location, new RegExp(`survey_id=${surveyId}`));
  assert.match(
    request("/thanks?seat=1234-2").body.toString(),
    /내 온라인 좌석 번호 <strong>1234-2<\/strong>/,
  );
});
