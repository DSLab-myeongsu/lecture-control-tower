import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  COURSE_BY_SLUG,
  COURSES,
  SEAT_LIMIT,
  evaluationQuestions,
} from "./questions.js";
import {
  currentSurveyRound,
  evaluationIsOpen,
  openSurveyDatabase,
  responseRows,
  transaction,
} from "./database.js";
import {
  TEXT_LIMIT,
  csvCell,
  encodeCsv,
  seatResponseGroups,
  surveyResultQuestions,
  validSeat,
} from "./results.js";
import * as views from "../../../dashboard/src/features/seminarAdmin/survey/views.ts";

function stylesheet(admin) {
  const directory = new URL(
    "../../../dashboard/src/features/seminarAdmin/survey/static/",
    import.meta.url,
  );
  const styles = readFileSync(new URL("styles.css", directory));
  return admin
    ? Buffer.concat([
        styles,
        Buffer.from("\n"),
        readFileSync(new URL("dashboard.css", directory)),
      ])
    : styles;
}

const kstNow = () =>
  new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 19) +
  "+09:00";
const today = () => kstNow().slice(0, 10);
const newSubmissionId = () => randomBytes(24).toString("base64url");
const HTML = "text/html; charset=utf-8";

function singleQuery(params, key, fallback) {
  const values = params.getAll(key);
  if (values.length > 1) throw Error("Duplicate query");
  return values[0] ?? fallback;
}

function requestedDay(params) {
  const value = singleQuery(params, "date", today());
  if (value === "all") return null;
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString().slice(0, 10) !== value ||
    value.startsWith("0000")
  )
    throw Error("Invalid date");
  return value;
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

function countsByCourse(db, sql, ...values) {
  return Object.fromEntries(
    db
      .prepare(sql)
      .all(...values)
      .map((row) => [row.course, row.count]),
  );
}

function surveyCsv(course, rows, evaluation, day) {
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
      ...questions.map((question) =>
        question.options.length
          ? (answers[question.key] ?? "")
          : csvCell(answers[question.key]),
      ),
    ]);
  return {
    body: encodeCsv(records),
    filename: `${course.slug}-${evaluation ? "evaluation-" + (day ?? "all") : "survey"}.csv`,
  };
}

function seatsCsv(course, groups, surveyQuestions, day) {
  const records = [
    [
      "좌석 번호",
      "응답 구분",
      "제출 순번",
      "응답 시각 (한국 시간)",
      "문항",
      "응답",
    ],
  ];
  for (const group of groups) {
    const sources = [
      ["강의 전 설문", group.survey, surveyQuestions],
      ["강의 후 설문", group.evaluation, evaluationQuestions(course)],
    ];
    for (const [label, rows, questions] of sources) {
      for (const [index, [timestamp, answers]] of rows.entries()) {
        for (const question of questions)
          if (question.key !== "seat")
            records.push([
              csvCell(group.seat),
              label,
              index + 1,
              timestamp,
              question.title,
              csvCell(answers[question.key]),
            ]);
      }
    }
  }
  return {
    body: encodeCsv(records),
    filename: `${course.slug}-seats-${day ?? "all"}.csv`,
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
}) {
  const course = slug === null ? null : COURSE_BY_SLUG.get(slug);
  const admin = course === null;
  const url = new URL(path, "http://localhost");
  const route = url.pathname.replace(/^\/+|\/+$/g, "");
  const params = url.searchParams;
  const form = parseForm(body, headers["content-type"]);
  const db = openSurveyDatabase(database);
  const send = (body, status = 200, contentType = HTML, extraHeaders = {}) => {
    if (contentType === HTML)
      body = body.replace(
        /((?:href|action)=")\/(?!\/)/g,
        (_, attribute) => attribute + prefix + "/",
      );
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
  const invalidDay = () =>
    message(
      "응답 날짜를 확인해 주세요",
      "YYYY-MM-DD 형식으로 날짜를 선택해 주세요.",
      400,
    );
  const csv = ({ body, filename }) =>
    send(body, 200, "text/csv; charset=utf-8", {
      "Content-Disposition": `attachment; filename="${filename}"`,
    });

  function saveSurvey(evaluation) {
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
          "강의 안내에서 설문을 다시 시작해 주세요.",
          400,
        );
      }
    }
    const errors = [];
    const answers = {};
    const seat = (form.seat ?? "").trim();
    if (validSeat(seat)) answers.seat = seat;
    else if (evaluation)
      return send(
        views.evaluationEntry(course, seat.slice(0, SEAT_LIMIT), true, submissionId),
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
        }),
        400,
      );
    const table = evaluation ? "evaluations" : "responses";
    const thanksPath = evaluation ? "/evaluation/thanks" : "/thanks";
    return transaction(db, () => {
      if (
        db
          .prepare(
            `SELECT 1 FROM ${table} WHERE submission_id = ? AND course = ?`,
          )
          .get(submissionId, course.slug)
      )
        return redirect(thanksPath);
      if (evaluation && !evaluationIsOpen(db, course.slug))
        return closedEvaluation();
      if (!evaluation && surveyRound !== currentSurveyRound(db, course.slug))
        return message(
          "설문이 초기화되었습니다",
          "강의 안내에서 강의 전 설문을 다시 열어 주세요.",
          409,
        );
      const timestamp = kstNow();
      if (evaluation)
        db.prepare(
          "INSERT INTO evaluations (submission_id,course,submitted_at,answers) VALUES (?,?,?,?) ON CONFLICT(submission_id) DO NOTHING",
        ).run(submissionId, course.slug, timestamp, JSON.stringify(answers));
      else
        db.prepare(
          "INSERT INTO responses (submission_id,course,submitted_at,answers,survey_round) VALUES (?,?,?,?,?) ON CONFLICT(submission_id) DO NOTHING",
        ).run(
          submissionId,
          course.slug,
          timestamp,
          JSON.stringify(answers),
          surveyRound,
        );
      return redirect(thanksPath);
    });
  }

  function publicRoute() {
    const validSubmissionId = (value) => /^[A-Za-z0-9_-]{32}$/.test(value ?? "");
    const requestedId = params.get("submission_id");
    if (method !== "POST" && ["survey/status", "evaluation/status"].includes(route)) {
      if (!validSubmissionId(requestedId)) return send("{}", 400, "application/json");
      const table = route === "survey/status" ? "responses" : "evaluations";
      const completed = Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE submission_id = ? AND course = ?`).get(requestedId, course.slug));
      return send(JSON.stringify({ completed }), 200, "application/json");
    }
    if (method === "POST") {
      if (route === "evaluation/start") {
        const seat = (form.seat ?? "").trim();
        if (!evaluationIsOpen(db, course.slug)) return closedEvaluation();
        if (!validSeat(seat))
          return send(
            views.evaluationEntry(course, seat.slice(0, SEAT_LIMIT), true, validSubmissionId(form.submission_id) ? form.submission_id : ""),
            400,
          );
        return send(
          views.surveyPage(course, validSubmissionId(form.submission_id) ? form.submission_id : newSubmissionId(), { seat }, [], {
            evaluation: true,
          }),
        );
      }
      if (["", "survey", "evaluation"].includes(route))
        return saveSurvey(route === "evaluation");
      return notFound();
    }
    if (!route)
      return send(views.landingPage(course, evaluationIsOpen(db, course.slug)));
    if (route === "survey") {
      const seats = params.getAll("seat").filter(Boolean);
      const seat = seats.length === 1 ? seats[0].trim() : "";
      return send(
        views.surveyPage(
          course,
          validSubmissionId(requestedId) ? requestedId : newSubmissionId(),
          validSeat(seat) ? { seat } : {},
          [],
          { surveyRound: currentSurveyRound(db, course.slug) },
        ),
      );
    }
    if (route === "evaluation")
      return evaluationIsOpen(db, course.slug)
        ? send(views.evaluationEntry(course, validSeat(params.get("seat") ?? "") ? params.get("seat") : "", false, validSubmissionId(requestedId) ? requestedId : ""))
        : closedEvaluation();
    if (route === "thanks" || route === "evaluation/thanks")
      return send(views.thanks(course, route === "evaluation/thanks"));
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
      parts.length === 3 &&
      parts[0] === "admin" &&
      parts[2] === "reset" &&
      COURSE_BY_SLUG.has(parts[1])
    ) {
      const slug = parts[1];
      return transaction(db, () => {
        const activeRound = currentSurveyRound(db, slug);
        if (form.reset_version !== String(activeRound))
          return message(
            "초기화 요청을 다시 확인해 주세요",
            "강의 전 설문 응답 현황에서 다시 시도해 주세요.",
            409,
          );
        db.prepare(
          "DELETE FROM responses WHERE course = ? AND survey_round = ?",
        ).run(slug, activeRound);
        db.prepare(
          "INSERT INTO survey_rounds (course,current_round) VALUES (?,?) ON CONFLICT(course) DO UPDATE SET current_round=excluded.current_round",
        ).run(slug, activeRound + 1n);
        return redirect(`/admin/${slug}`);
      });
    }
    if (
      parts.length === 4 &&
      parts[0] === "admin" &&
      parts[1] === "evaluations" &&
      parts[3] === "status" &&
      COURSE_BY_SLUG.has(parts[2])
    ) {
      let day;
      try {
        day = requestedDay(params);
      } catch {
        return invalidDay();
      }
      if (!["open", "close"].includes(form.state))
        return message(
          "접수 상태를 확인해 주세요",
          "접수 버튼을 다시 눌러주세요.",
          400,
        );
      db.prepare(
        "INSERT INTO evaluation_intake (course,is_open) VALUES (?,?) ON CONFLICT(course) DO UPDATE SET is_open=excluded.is_open",
      ).run(parts[2], Number(form.state === "open"));
      return redirect(`/admin/evaluations/${parts[2]}?date=${day ?? "all"}`);
    }
    return notFound();
  }

  function adminGet() {
    if (!route) return redirect("/admin");
    const parts = route.split("/");
    if (parts.shift() !== "admin") return notFound();
    const seats = parts[0] === "seats";
    const evaluation = parts[0] === "evaluations";
    if (seats || evaluation) parts.shift();
    const selected = parts.length
      ? COURSE_BY_SLUG.get(parts.shift())
      : COURSES[0];
    const action = parts.join("/");
    if (
      !selected ||
      !(
        seats
          ? ["", "csv"]
          : evaluation
            ? ["", "csv", "report"]
            : ["", "csv", "reset"]
      ).includes(action)
    )
      return notFound();
    let day = null;
    if (seats || evaluation)
      try {
        day = requestedDay(params);
      } catch {
        return invalidDay();
      }
    return transaction(
      db,
      () => {
        if (seats) {
          let seatSearch;
          try {
            seatSearch = singleQuery(params, "seat", "").trim();
            if (seatSearch && !validSeat(seatSearch)) throw Error();
          } catch {
            return message(
              "조회 조건을 확인해 주세요",
              "좌석 번호는 숫자만 입력해 주세요.",
              400,
            );
          }
          const surveyRows = responseRows(db, "responses", selected, {
            surveyRound: currentSurveyRound(db, selected.slug),
          });
          const evaluationRows = responseRows(db, "evaluations", selected, {
            day,
          });
          const surveyQuestions = surveyResultQuestions(selected, surveyRows);
          const groups = seatResponseGroups(
            surveyRows,
            evaluationRows,
            seatSearch,
          );
          if (action === "csv")
            return csv(seatsCsv(selected, groups, surveyQuestions, day));
          const days = new Set(
            db
              .prepare(
                "SELECT DISTINCT substr(submitted_at,1,10) AS day FROM evaluations WHERE course=?",
              )
              .all(selected.slug)
              .map((row) => row.day),
          );
          days.add(today());
          if (day) days.add(day);
          return send(
            views.seatDashboard(
              selected,
              groups,
              surveyQuestions,
              day,
              [...days].sort().reverse(),
              seatSearch,
            ),
          );
        }
        if (evaluation) {
          const rows = responseRows(db, "evaluations", selected, { day });
          if (action === "report")
            return send(views.evaluationReport(selected, rows, day));
          if (action === "csv")
            return csv(surveyCsv(selected, rows, true, day));
          const counts = countsByCourse(
            db,
            "SELECT course,COUNT(*) AS count FROM evaluations" +
              (day ? " WHERE substr(submitted_at,1,10)=?" : "") +
              " GROUP BY course",
            ...(day ? [day] : []),
          );
          return send(
            views.dashboard(selected, counts, rows, {
              evaluation: true,
              day,
              evaluationOpen: evaluationIsOpen(db, selected.slug),
            }),
          );
        }
        const activeRound = currentSurveyRound(db, selected.slug);
        if (action === "reset") {
          const { count } = db
            .prepare(
              "SELECT COUNT(*) AS count FROM responses WHERE course=? AND survey_round=?",
            )
            .get(selected.slug, activeRound);
          return send(views.surveyResetPage(selected, activeRound, count));
        }
        const rows = responseRows(db, "responses", selected, {
          surveyRound: activeRound,
        });
        if (action === "csv")
          return csv(surveyCsv(selected, rows, false, null));
        const counts = countsByCourse(
          db,
          "SELECT r.course,COUNT(*) AS count FROM responses r LEFT JOIN survey_rounds s ON s.course=r.course WHERE r.survey_round=COALESCE(s.current_round,1) GROUP BY r.course",
        );
        return send(views.dashboard(selected, counts, rows));
      },
      "DEFERRED",
    );
  }

  try {
    if (!course && !admin) return notFound();
    if (method !== "POST" && route === "styles.css")
      return send(stylesheet(admin), 200, "text/css; charset=utf-8");
    return admin
      ? method === "POST"
        ? adminPost()
        : adminGet()
      : publicRoute();
  } finally {
    db.close();
  }
}
