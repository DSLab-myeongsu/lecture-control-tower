import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import {
  COURSE_BY_SLUG,
  SEAT_LIMIT,
  evaluationQuestions,
} from "./questions.js";
import { openSurveyStore } from "./database.js";
import {
  TEXT_LIMIT,
  answerText,
  csvCell,
  encodeCsv,
  surveyResultQuestions,
  validSeatIn,
} from "./results.js";
import { surveyResults } from "./summary.js";
import { resolveSurveyCourse } from "../repositories/surveyCourses.js";
import * as views from "../../../dashboard/src/features/seminarAdmin/survey/views.ts";

const stylesheetCache = new Map();

function readCachedAsset(url) {
  const mtimeMs = statSync(url).mtimeMs;
  const cached = stylesheetCache.get(url.href);
  if (cached && cached.mtimeMs === mtimeMs) return cached.buffer;
  const buffer = readFileSync(url);
  stylesheetCache.set(url.href, { mtimeMs, buffer });
  return buffer;
}

function stylesheet(admin) {
  const directory = new URL(
    "../../../dashboard/src/features/seminarAdmin/survey/static/",
    import.meta.url,
  );
  const styles = readCachedAsset(new URL("styles.css", directory));
  return admin
    ? Buffer.concat([
        styles,
        Buffer.from("\n"),
        readCachedAsset(new URL("dashboard.css", directory)),
      ])
    : styles;
}

const kstNow = () =>
  new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 19) +
  "+09:00";
const newSubmissionId = () => randomBytes(24).toString("base64url");
const HTML = "text/html; charset=utf-8";

function singleQuery(params, key, fallback) {
  const values = params.getAll(key);
  if (values.length > 1) throw Error("Duplicate query");
  return values[0] ?? fallback;
}

function parseForm(body, contentType) {
  if (
    !body.length ||
    body.length > 32768 ||
    contentType !== "application/x-www-form-urlencoded"
  )
    return {};
  try {
    const fields = [
      ...new URLSearchParams(
        new TextDecoder("utf-8", { fatal: true }).decode(body),
      ),
    ];
    if (
      fields.length > 24 ||
      new Set(fields.map(([key]) => key)).size !== fields.length
    )
      return {};
    return Object.fromEntries(fields);
  } catch {
    return {};
  }
}

function surveyCsv(course, rows, evaluation, runId) {
  const questions = evaluation
    ? [
        { key: "seat", title: "좌석 번호", options: [] },
        ...evaluationQuestions(course),
      ]
    : surveyResultQuestions(course, rows);
  const records = [
    ["응답 시각 (한국 시간)", ...questions.map((question) => question.title)],
  ];
  for (const [timestamp, answers] of rows)
    records.push([
      timestamp,
      ...questions.map((question) => csvCell(answerText(question, answers))),
    ]);
  return {
    body: encodeCsv(records),
    filename: `${course.slug}-${evaluation ? "evaluation" : "survey"}-${encodeURIComponent(runId)}.csv`,
  };
}

export function handleSurvey({
  database,
  course: slug,
  prefix,
  path,
  method,
  body,
  headers,
  currentRun = null,
  knownRuns = [],
  seatRoster = null,
  readOnlyResults = false,
  openStore = null,
}) {
  const course = slug === null ? null : COURSE_BY_SLUG.get(slug);
  const admin = course === null;
  const url = new URL(path, "http://localhost");
  const route = url.pathname.replace(/^\/+|\/+$/g, "");
  const params = url.searchParams;
  const form = parseForm(body, headers["content-type"]);
  const send = (body, status = 200, contentType = HTML, extraHeaders = {}) => {
    if (contentType === HTML) body = views.withPrefix(body, prefix);
    return {
      status,
      body: Buffer.isBuffer(body) ? body : Buffer.from(body),
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "same-origin",
        "Content-Security-Policy": `default-src 'self'; script-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors ${admin ? "'self'" : "'none'"}`,
        ...extraHeaders,
      },
    };
  };
  const redirect = (location) =>
    send("", 303, HTML, { Location: prefix + location });
  const message = (title, details, status) =>
    send(views.message(title, details, admin), status);
  const notFound = () =>
    message(
      "페이지를 찾을 수 없습니다",
      "받으신 링크의 주소를 확인해 주세요.",
      404,
    );
  const closedEvaluation = () =>
    message(
      "강의 후 설문 접수가 마감되었습니다",
      "강의에 참여해 주셔서 감사합니다.",
      403,
    );
  const invalidRun = () =>
    message(
      "서버 실행을 확인해 주세요",
      "조회할 서버 실행을 다시 선택해 주세요.",
      400,
    );
  const staleRun = () =>
    message(
      "강의 서버가 다시 실행되었습니다",
      "설문 링크를 다시 열어 작성해 주세요.",
      409,
    );
  const activeRunId = currentRun?.id ?? null;
  const matchesRun = () => !currentRun || form.run_id === activeRunId;
  const csv = ({ body, filename }) =>
    send(body, 200, "text/csv; charset=utf-8", {
      "Content-Disposition": `attachment; filename="${filename}"`,
    });

  const validSubmissionId = (value) => /^[A-Za-z0-9_-]{32}$/.test(value ?? "");

  function saveSurvey(evaluation) {
    if (!matchesRun()) return staleRun();
    const submissionId = form.submission_id ?? "";
    if (!/^[A-Za-z0-9_-]{32}$/.test(submissionId))
      return message(
        "응답을 제출하지 못했습니다",
        "설문을 다시 열어 작성해 주세요.",
        400,
      );
    let surveyRound = 1n;
    if (!evaluation) {
      try {
        const rawRound = (form.survey_round ?? "1").trim();
        if (!/^[+]?\d+$/.test(rawRound)) throw Error();
        surveyRound = BigInt(rawRound);
        if (surveyRound < 1n || surveyRound > 9223372036854775807n)
          throw Error();
      } catch {
        return message(
          "설문을 다시 열어 주세요",
          "강의 전 설문 링크를 다시 열어 주세요.",
          400,
        );
      }
    }
    const errors = [];
    const answers = {};
    const surveyId = validSubmissionId(form.survey_id) ? form.survey_id : "";
    const seat = (form.seat ?? "").trim();
    const seatArea = ["onsite", "online"].includes(form.seat_area)
      ? form.seat_area
      : "";
    if (seatArea) answers.seat_area = seatArea;
    if (validSeatIn(seat, seatArea)) answers.seat = seat;
    else if (evaluation)
      return send(
        views.evaluationEntry(
          course,
          seat.slice(0, SEAT_LIMIT),
          true,
          submissionId,
          activeRunId,
          seatArea,
          surveyId,
        ),
        400,
      );
    else {
      errors.push("seat");
      answers.seat = seat.slice(0, SEAT_LIMIT);
    }
    const questions = evaluation
      ? evaluationQuestions(course)
      : course.questions;
    for (const question of questions) {
      if (question.key === "seat") continue;
      const value = form[question.key] ?? "";
      if (question.otherLabel && value === "other") {
        const key = question.key + "_other";
        const detail = Array.from((form[key] ?? "").trim());
        answers[question.key] = question.otherLabel;
        answers[key] = detail.slice(0, TEXT_LIMIT).join("");
        if (!detail.length || detail.length > TEXT_LIMIT)
          errors.push(question.key);
        continue;
      }
      if (question.options.length) {
        const index = question.options.findIndex(
          (_, index) => String(index) === value,
        );
        if (index >= 0) answers[question.key] = question.options[index];
        else if (question.required || value) errors.push(question.key);
      } else if (value.trim()) {
        const characters = Array.from(value.trim());
        answers[question.key] = characters.slice(0, TEXT_LIMIT).join("");
        if (characters.length > TEXT_LIMIT) errors.push(question.key);
      }
    }
    if (errors.length)
      return send(
        views.surveyPage(course, submissionId, answers, errors, {
          evaluation,
          surveyRound,
          runId: activeRunId,
          surveyId,
        }),
        400,
      );
    const table = evaluation ? "evaluations" : "responses";
    const onlineSeat = seatArea === "online" ? { seat } : {};
    // 제출 완료 화면에서 좌석 번호를 확인하고 추가 자료를 받을 수 있도록 전달한다.
    const thanksPath = evaluation
      ? "/evaluation/thanks?" +
        new URLSearchParams({
          submission_id: submissionId,
          ...(surveyId ? { survey_id: surveyId } : {}),
          ...onlineSeat,
        })
      : seatArea === "online"
        ? "/thanks?" + new URLSearchParams(onlineSeat)
        : "/thanks";
    const kind = evaluation ? "evaluation" : "survey";
    return store.withLock(() => {
      if (store.hasSubmission(table, course.slug, submissionId, activeRunId))
        return {
          ...redirect(thanksPath),
          surveyEvent: {
            type: "submitted",
            kind,
            course: course.slug,
            submissionId,
            duplicate: true,
          },
        };
      if (evaluation && !store.evaluationIsOpen(course.slug))
        return closedEvaluation();
      if (!evaluation && surveyRound !== store.currentSurveyRound(course.slug))
        return message(
          "설문이 초기화되었습니다",
          "강의 전 설문 링크를 다시 열어 주세요.",
          409,
        );
      store.saveSubmission(table, {
        submissionId,
        courseSlug: course.slug,
        submittedAt: kstNow(),
        answers,
        surveyRound,
        run: currentRun,
      });
      return {
        ...redirect(thanksPath),
        surveyEvent: {
          type: "submitted",
          kind,
          course: course.slug,
          submissionId,
          duplicate: false,
        },
      };
    });
  }

  function publicRoute() {
    const requestedId = params.get("submission_id");
    if (
      method !== "POST" &&
      ["survey/status", "evaluation/status"].includes(route)
    ) {
      if (!validSubmissionId(requestedId))
        return send("{}", 400, "application/json");
      const table = route === "survey/status" ? "responses" : "evaluations";
      const completed = store.hasSubmission(
        table,
        course.slug,
        requestedId,
        activeRunId,
      );
      return send(JSON.stringify({ completed }), 200, "application/json");
    }
    if (method === "POST") {
      if (route === "evaluation/start") {
        if (!matchesRun()) return staleRun();
        const seat = (form.seat ?? "").trim();
        const seatArea = ["onsite", "online"].includes(form.seat_area)
          ? form.seat_area
          : "";
        if (!store.evaluationIsOpen(course.slug)) return closedEvaluation();
        const surveyId = validSubmissionId(form.survey_id)
          ? form.survey_id
          : "";
        if (!validSeatIn(seat, seatArea))
          return send(
            views.evaluationEntry(
              course,
              seat.slice(0, SEAT_LIMIT),
              true,
              validSubmissionId(form.submission_id) ? form.submission_id : "",
              activeRunId,
              seatArea,
              surveyId,
            ),
            400,
          );
        return send(
          views.surveyPage(
            course,
            validSubmissionId(form.submission_id)
              ? form.submission_id
              : newSubmissionId(),
            { seat, seat_area: seatArea },
            [],
            {
              evaluation: true,
              runId: activeRunId,
              surveyId,
            },
          ),
        );
      }
      if (["", "survey", "evaluation"].includes(route))
        return saveSurvey(route === "evaluation");
      return notFound();
    }
    if (!route || route === "survey") {
      const seats = params.getAll("seat").filter(Boolean);
      const seatArea = ["onsite", "online"].includes(params.get("seat_area"))
        ? params.get("seat_area")
        : "";
      const seat = seats.length === 1 ? seats[0].trim() : "";
      return send(
        views.surveyPage(
          course,
          validSubmissionId(requestedId) ? requestedId : newSubmissionId(),
          {
            ...(validSeatIn(seat, seatArea) ? { seat } : {}),
            seat_area: seatArea,
          },
          [],
          {
            surveyRound: store.currentSurveyRound(course.slug),
            runId: activeRunId,
          },
        ),
      );
    }
    const surveyId = validSubmissionId(params.get("survey_id"))
      ? params.get("survey_id")
      : "";
    if (route === "evaluation") {
      const seat = params.get("seat") ?? "";
      const seatArea = ["onsite", "online"].includes(params.get("seat_area"))
        ? params.get("seat_area")
        : "";
      return store.evaluationIsOpen(course.slug)
        ? send(
            views.evaluationEntry(
              course,
              validSeatIn(seat, seatArea) ? seat : "",
              false,
              validSubmissionId(requestedId) ? requestedId : newSubmissionId(),
              activeRunId,
              seatArea,
              surveyId,
            ),
          )
        : closedEvaluation();
    }
    const onlineSeat = validSeatIn(params.get("seat") ?? "", "online")
      ? params.get("seat")
      : "";
    if (route === "evaluation/thanks")
      return send(
        views.thanks(course, true, {
          evaluationId: validSubmissionId(requestedId) ? requestedId : "",
          surveyId,
          onlineSeat,
        }),
      );
    if (route === "thanks")
      return send(views.thanks(course, false, { onlineSeat }));
    return notFound();
  }

  function adminPost() {
    const origin = headers.origin;
    if (
      origin &&
      ![`http://${headers.host}`, `https://${headers.host}`].includes(origin)
    )
      return message(
        "요청을 확인해 주세요",
        "관리자 화면에서 다시 시도해 주세요.",
        403,
      );
    const parts = route.split("/");
    if (
      parts.length !== 4 ||
      parts[0] !== "admin" ||
      parts[1] !== "evaluations" ||
      parts[3] !== "status" ||
      !COURSE_BY_SLUG.has(parts[2])
    )
      return notFound();
    if (!matchesRun() || params.get("runId") !== (activeRunId ?? "legacy"))
      return staleRun();
    if (!["open", "close"].includes(form.state))
      return message(
        "접수 상태를 확인해 주세요",
        "접수 버튼을 다시 눌러주세요.",
        400,
      );
    const open = form.state === "open";
    store.withLock(() => store.setEvaluationIntake(parts[2], open));
    return {
      ...redirect(
        `/admin/evaluations/${parts[2]}?runId=${encodeURIComponent(activeRunId ?? "legacy")}`,
      ),
      surveyEvent: {
        type: "intake-changed",
        kind: "evaluation",
        course: parts[2],
        open,
      },
    };
  }

  function requestedRun() {
    const requestedRunId = singleQuery(params, "runId", undefined);
    if (
      requestedRunId !== undefined &&
      (!requestedRunId || requestedRunId.length > 160)
    )
      throw Error("Invalid server run");
    return requestedRunId;
  }

  function getResults({ evaluation, courseSlug, requestedRunId }) {
    return surveyResults(store, {
      currentRun,
      knownRuns,
      seatRoster,
      currentOnly: readOnlyResults,
      requestedRunId,
      courseSlug,
      evaluation,
    });
  }

  function instructorResults() {
    if (method !== "GET") return send("{}", 405, "application/json");
    if (route) return send("{}", 404, "application/json");
    let phase, requestedRunId;
    try {
      phase = singleQuery(params, "phase", "survey");
      requestedRunId = requestedRun();
      if (
        !currentRun ||
        (requestedRunId !== undefined && requestedRunId !== currentRun.id) ||
        !["survey", "evaluation"].includes(phase)
      )
        throw Error("Invalid survey selection");
    } catch {
      return send(
        JSON.stringify({ error: "Invalid survey selection" }),
        400,
        "application/json",
      );
    }
    // 강사의 조회 대상은 클라이언트 선택값이 아닌 현재 실행의 강의 설정으로 고정한다.
    const courseSlug = resolveSurveyCourse(
      currentRun.lectureName ?? currentRun.lectureId,
    );
    if (!courseSlug)
      return send(
        JSON.stringify({ code: "SURVEY_COURSE_UNCONFIGURED" }),
        400,
        "application/json",
      );
    const result = store.withLock(() =>
      getResults({
        evaluation: phase === "evaluation",
        courseSlug,
        requestedRunId: currentRun.id,
      }),
    );
    return result
      ? send(JSON.stringify(result.model), 200, "application/json")
      : send(
          JSON.stringify({ error: "Unknown server run" }),
          400,
          "application/json",
        );
  }

  function adminGet() {
    if (!route) return redirect("/admin");
    const parts = route.split("/");
    if (parts.shift() !== "admin") return notFound();
    const evaluation = parts[0] === "evaluations";
    if (evaluation) parts.shift();
    const courseSlug = parts.shift();
    const action = parts.join("/");
    if (
      (courseSlug && !COURSE_BY_SLUG.has(courseSlug)) ||
      !["", "csv"].includes(action)
    )
      return notFound();
    if (params.has("date")) return invalidRun();
    let requestedRunId;
    try {
      requestedRunId = requestedRun();
    } catch {
      return invalidRun();
    }
    return store.withLock(() => {
      const result = getResults({ evaluation, courseSlug, requestedRunId });
      if (!result) return invalidRun();
      const { model, course, rows } = result;
      if (action === "csv")
        return csv(surveyCsv(course, rows, evaluation, model.selectedRunId));
      return send(views.dashboard(model, store.evaluationIsOpen(course.slug)));
    });
  }

  if (!course && !admin) return notFound();
  if (method !== "POST" && route === "styles.css")
    return send(stylesheet(admin), 200, "text/css; charset=utf-8");
  const store = openStore ? openStore(database) : openSurveyStore(database);
  try {
    if (readOnlyResults) return instructorResults();
    return admin
      ? method === "POST"
        ? adminPost()
        : adminGet()
      : publicRoute();
  } finally {
    if (!openStore) store.close();
  }
}
