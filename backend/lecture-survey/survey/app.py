import csv
import io
import json
import re
import secrets
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from http import HTTPStatus
from urllib.parse import parse_qs, urlsplit

from .questions import (
    COURSE_BY_SLUG,
    COURSES,
    SEAT,
    SEAT_LIMIT,
    evaluation_questions,
)

KST = timezone(timedelta(hours=9))
SUBMISSION_ID = re.compile(r"[A-Za-z0-9_-]{32}")

from .database import current_survey_round, evaluation_is_open
from .presentation import view
from .results import (
    TEXT_LIMIT,
    csv_cell,
    seat_response_groups,
    survey_result_questions,
    valid_seat,
)


class SurveyHandler:
    # HTTP 응답은 handler.py의 메인 서버 어댑터가 생성한다.
    def send_content(
        self,
        body,
        status=HTTPStatus.OK,
        content_type="text/html; charset=utf-8",
        headers=(),
    ):
        raise NotImplementedError

    def redirect(self, location):
        self.send_content("", HTTPStatus.SEE_OTHER, headers=(("Location", location),))

    def message(self, title, details, status):
        is_admin_site = self.server.course is None
        self.send_content(view("message", title, details, admin=is_admin_site), status)

    def not_found(self):
        self.message(
            "페이지를 찾을 수 없습니다",
            "받으신 링크의 주소를 확인해 주세요.",
            HTTPStatus.NOT_FOUND,
        )

    def route(self):
        return urlsplit(self.path).path.strip("/").split("/")

    def do_GET(self):
        route = self.route()
        if route == ["styles.css"]:
            return self.send_content(
                view("stylesheet", self.server.dashboard_mode),
                content_type="text/css; charset=utf-8",
            )
        course = self.server.course
        if course is not None:
            if route in ([""], ["evaluation"]):
                with closing(self.server.connect()) as db:
                    is_open = evaluation_is_open(db, course.slug)
                if route == [""]:
                    return self.send_content(view("landing_page", course, is_open))
                if not is_open:
                    return self.closed_evaluation()
            if route == ["survey"]:
                seats = parse_qs(urlsplit(self.path).query).get(SEAT.key, [])
                seat = seats[0].strip() if len(seats) == 1 else ""
                initial_answers = {SEAT.key: seat} if valid_seat(seat) else None
                with closing(self.server.connect()) as db:
                    survey_round = current_survey_round(db, course.slug)
                return self.send_content(
                    view(
                        "survey_page",
                        course,
                        secrets.token_urlsafe(24),
                        initial_answers,
                        survey_round=survey_round,
                    )
                )
            if route == ["evaluation"]:
                return self.send_content(view("evaluation_entry", course))
            if route == ["thanks"]:
                return self.send_content(view("thanks", course))
            if route == ["evaluation", "thanks"]:
                return self.send_content(view("thanks", course, evaluation=True))
        elif route == [""]:
            return self.redirect("/admin")
        elif route[0] == "admin":
            return self.admin_get(route[1:])
        return self.not_found()

    def do_POST(self):
        route = self.route()
        if self.server.course is not None:
            if route == ["evaluation", "start"]:
                return self.start_evaluation(self.server.course)
            if route in (["survey"], [""], ["evaluation"]):
                return self.save_survey(
                    self.server.course, evaluation=route == ["evaluation"]
                )
            return self.not_found()
        if route[0] != "admin":
            return self.not_found()
        origin = self.headers.get("Origin")
        host = self.headers.get("Host")
        if origin and origin not in (f"http://{host}", f"https://{host}"):
            return self.message(
                "요청을 확인해 주세요",
                "관리자 화면에서 다시 시도해 주세요.",
                HTTPStatus.FORBIDDEN,
            )
        if len(route) == 3 and route[1] in COURSE_BY_SLUG and route[2] == "reset":
            return self.reset_survey(COURSE_BY_SLUG[route[1]])
        if (
            len(route) == 4
            and route[1] == "evaluations"
            and route[2] in COURSE_BY_SLUG
            and route[3] == "status"
        ):
            return self.update_evaluation_status(COURSE_BY_SLUG[route[2]])
        return self.not_found()

    def closed_evaluation(self):
        return self.message(
            "강의평가 접수가 마감되었습니다",
            "강의에 참여해 주셔서 감사합니다.",
            HTTPStatus.FORBIDDEN,
        )

    def read_form(self):
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if (
                not 0 < size <= 32768
                or self.headers.get_content_type()
                != "application/x-www-form-urlencoded"
            ):
                return {}
            fields = parse_qs(
                self.rfile.read(size).decode("utf-8"),
                keep_blank_values=True,
                max_num_fields=24,
            )
        except (ValueError, UnicodeDecodeError):
            return {}
        if any(len(values) != 1 for values in fields.values()):
            return {}
        return {key: values[0] for key, values in fields.items()}

    def start_evaluation(self, course):
        seat = self.read_form().get(SEAT.key, "").strip()
        with closing(self.server.connect()) as db:
            if not evaluation_is_open(db, course.slug):
                return self.closed_evaluation()
        if not valid_seat(seat):
            return self.send_content(
                view("evaluation_entry", course, seat[:SEAT_LIMIT], error=True),
                HTTPStatus.BAD_REQUEST,
            )
        return self.send_content(
            view(
                "survey_page",
                course,
                secrets.token_urlsafe(24),
                {SEAT.key: seat},
                evaluation=True,
            ),
        )

    def save_survey(self, course, *, evaluation=False):
        form = self.read_form()
        submission_id = form.get("submission_id", "")
        if not SUBMISSION_ID.fullmatch(submission_id):
            return self.message(
                "응답을 제출하지 못했습니다",
                "설문을 다시 열어 작성해 주세요.",
                HTTPStatus.BAD_REQUEST,
            )
        survey_round = 1
        if not evaluation:
            try:
                survey_round = int(form.get("survey_round", "1"))
                if not 1 <= survey_round <= 9223372036854775807:
                    raise ValueError
            except ValueError:
                return self.message(
                    "설문을 다시 열어 주세요",
                    "강의 안내에서 설문을 다시 시작해 주세요.",
                    HTTPStatus.BAD_REQUEST,
                )
        errors = []
        answers = {}
        seat = form.get(SEAT.key, "").strip()
        if valid_seat(seat):
            answers[SEAT.key] = seat
        elif evaluation:
            return self.send_content(
                view("evaluation_entry", course, seat[:SEAT_LIMIT], error=True),
                HTTPStatus.BAD_REQUEST,
            )
        else:
            errors.append(SEAT.key)
            answers[SEAT.key] = seat[:SEAT_LIMIT]
        questions = evaluation_questions(course) if evaluation else course.questions
        for question in questions:
            if question.key == SEAT.key:
                continue
            value = form.get(question.key, "")
            if question.options:
                options = {
                    str(index): label for index, label in enumerate(question.options)
                }
                if value in options:
                    answers[question.key] = options[value]
                elif question.required or value:
                    errors.append(question.key)
            elif value.strip():
                value = value.strip()
                answers[question.key] = value[:TEXT_LIMIT]
                if len(value) > TEXT_LIMIT:
                    errors.append(question.key)
        if errors:
            return self.send_content(
                view(
                    "survey_page",
                    course,
                    submission_id,
                    answers,
                    errors,
                    evaluation=evaluation,
                    survey_round=survey_round,
                ),
                HTTPStatus.BAD_REQUEST,
            )
        submitted_at = datetime.now(KST).isoformat(timespec="seconds")
        table = "evaluations" if evaluation else "responses"
        thanks_path = "/evaluation/thanks" if evaluation else "/thanks"
        with closing(self.server.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute(
                f"SELECT 1 FROM {table} WHERE submission_id = ? AND course = ?",
                (submission_id, course.slug),
            ).fetchone()
            if existing:
                return self.redirect(thanks_path)
            if evaluation:
                if not evaluation_is_open(db, course.slug):
                    return self.closed_evaluation()
                db.execute(
                    """
                    INSERT INTO evaluations (submission_id, course, submitted_at, answers) VALUES (?, ?, ?, ?)
                    ON CONFLICT(submission_id) DO NOTHING
                """,
                    (
                        submission_id,
                        course.slug,
                        submitted_at,
                        json.dumps(answers, ensure_ascii=False),
                    ),
                )
            else:
                if survey_round != current_survey_round(db, course.slug):
                    return self.message(
                        "설문이 초기화되었습니다",
                        "강의 안내에서 사전 설문을 다시 열어 주세요.",
                        HTTPStatus.CONFLICT,
                    )
                db.execute(
                    """
                    INSERT INTO responses (submission_id, course, submitted_at, answers, survey_round)
                    VALUES (?, ?, ?, ?, ?) ON CONFLICT(submission_id) DO NOTHING
                """,
                    (
                        submission_id,
                        course.slug,
                        submitted_at,
                        json.dumps(answers, ensure_ascii=False),
                        survey_round,
                    ),
                )
        return self.redirect(thanks_path)

    def reset_survey(self, course):
        expected = self.read_form().get("reset_version")
        with closing(self.server.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            active_round = current_survey_round(db, course.slug)
            if expected != str(active_round):
                return self.message(
                    "초기화 요청을 다시 확인해 주세요",
                    "사전 설문 응답 현황에서 다시 시도해 주세요.",
                    HTTPStatus.CONFLICT,
                )
            db.execute(
                "DELETE FROM responses WHERE course = ? AND survey_round = ?",
                (course.slug, active_round),
            )
            # 기존 버전 값을 갱신해 초기화 전에 열린 제출·확인 폼을 무효화한다.
            db.execute(
                """
                INSERT INTO survey_rounds (course, current_round) VALUES (?, ?)
                ON CONFLICT(course) DO UPDATE SET current_round = excluded.current_round
            """,
                (course.slug, active_round + 1),
            )
        return self.redirect(f"/admin/{course.slug}")

    def requested_day(self):
        params = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
        (value,) = params.get("date", [datetime.now(KST).date().isoformat()])
        if value == "all":
            return None
        day = date.fromisoformat(value)
        if day.isoformat() != value:
            raise ValueError
        return day

    def invalid_day(self):
        return self.message(
            "응답 날짜를 확인해 주세요",
            "YYYY-MM-DD 형식으로 날짜를 선택해 주세요.",
            HTTPStatus.BAD_REQUEST,
        )

    def response_rows(self, db, table, course, day=None, *, survey_round=None):
        condition = ""
        values = (course.slug,)
        if day:
            condition = " AND substr(submitted_at, 1, 10) = ?"
            values = (*values, day.isoformat())
        if survey_round is not None:
            condition = " AND survey_round = ?"
            values = (*values, survey_round)
        return [
            (timestamp, json.loads(answers))
            for timestamp, answers in db.execute(
                f"""SELECT submitted_at, answers FROM {table}
                    WHERE course = ?{condition} ORDER BY submitted_at, rowid""",
                values,
            )
        ]

    def update_evaluation_status(self, course):
        try:
            day = self.requested_day()
        except ValueError:
            return self.invalid_day()
        state = self.read_form().get("state")
        if state not in ("open", "close"):
            return self.message(
                "접수 상태를 확인해 주세요",
                "접수 버튼을 다시 눌러주세요.",
                HTTPStatus.BAD_REQUEST,
            )
        with closing(self.server.connect()) as db, db:
            db.execute(
                """
                INSERT INTO evaluation_intake (course, is_open) VALUES (?, ?)
                ON CONFLICT(course) DO UPDATE SET is_open = excluded.is_open
            """,
                (course.slug, state == "open"),
            )
        return self.redirect(f"/admin/evaluations/{course.slug}?date={day or 'all'}")

    def admin_survey(self, course, action):
        with closing(self.server.connect()) as db:
            db.execute("BEGIN")
            active_round = current_survey_round(db, course.slug)
            if action == ["reset"]:
                count = db.execute(
                    "SELECT COUNT(*) FROM responses WHERE course = ? AND survey_round = ?",
                    (course.slug, active_round),
                ).fetchone()[0]
                return self.send_content(
                    view("survey_reset_page", course, active_round, count)
                )
            rows = self.response_rows(
                db, "responses", course, survey_round=active_round
            )
            if action == ["csv"]:
                return self.export_csv(course, rows)
            counts = dict(
                db.execute("""
                SELECT r.course, COUNT(*) FROM responses r
                LEFT JOIN survey_rounds s ON s.course = r.course
                WHERE r.survey_round = COALESCE(s.current_round, 1)
                GROUP BY r.course
            """)
            )
        return self.send_content(view("dashboard", course, counts, rows))

    def admin_seats(self, route):
        if route and (route[0] not in COURSE_BY_SLUG or route[1:] not in ([], ["csv"])):
            return self.not_found()
        course = COURSE_BY_SLUG[route[0]] if route else COURSES[0]
        params = parse_qs(urlsplit(self.path).query, keep_blank_values=True)
        try:
            day = self.requested_day()
        except ValueError:
            return self.invalid_day()
        with closing(self.server.connect()) as db:
            db.execute("BEGIN")
            active_round = current_survey_round(db, course.slug)
            try:
                (seat_search,) = params.get("seat", [""])
                seat_search = seat_search.strip()
                if seat_search and not valid_seat(seat_search):
                    raise ValueError
            except ValueError:
                return self.message(
                    "조회 조건을 확인해 주세요",
                    "좌석 번호는 숫자만 입력해 주세요.",
                    HTTPStatus.BAD_REQUEST,
                )
            survey_rows = self.response_rows(
                db, "responses", course, survey_round=active_round
            )
            evaluation_rows = self.response_rows(db, "evaluations", course, day)
            survey_questions = survey_result_questions(course, survey_rows)
            groups = seat_response_groups(survey_rows, evaluation_rows, seat_search)
            if route[1:] == ["csv"]:
                return self.export_seats(course, groups, survey_questions, day)
            days = {
                value
                for (value,) in db.execute(
                    "SELECT DISTINCT substr(submitted_at, 1, 10) FROM evaluations WHERE course = ?",
                    (course.slug,),
                )
            }
        days.add(datetime.now(KST).date().isoformat())
        if day:
            days.add(day.isoformat())
        return self.send_content(
            view(
                "seat_dashboard",
                course,
                groups,
                survey_questions,
                day,
                sorted(days, reverse=True),
                seat_search,
            )
        )

    def admin_get(self, route):
        if route[:1] == ["seats"]:
            return self.admin_seats(route[1:])
        evaluation = route[:1] == ["evaluations"]
        if evaluation:
            route = route[1:]
        actions = ([], ["csv"], ["report"]) if evaluation else ([], ["csv"], ["reset"])
        if route and (route[0] not in COURSE_BY_SLUG or route[1:] not in actions):
            return self.not_found()
        course = COURSE_BY_SLUG[route[0]] if route else COURSES[0]
        action = route[1:]
        if not evaluation:
            return self.admin_survey(course, action)
        try:
            day = self.requested_day()
        except ValueError:
            return self.invalid_day()
        with closing(self.server.connect()) as db:
            rows = self.response_rows(db, "evaluations", course, day)
            if action == ["report"]:
                return self.send_content(view("evaluation_report", course, rows, day))
            if action == ["csv"]:
                return self.export_csv(course, rows, evaluation=True, day=day)
            date_clause = " WHERE substr(submitted_at, 1, 10) = ?" if day else ""
            date_values = (day.isoformat(),) if day else ()
            counts = dict(
                db.execute(
                    f"SELECT course, COUNT(*) FROM evaluations{date_clause} GROUP BY course",
                    date_values,
                )
            )
            is_open = evaluation_is_open(db, course.slug)
        return self.send_content(
            view(
                "dashboard",
                course,
                counts,
                rows,
                evaluation=True,
                day=day,
                evaluation_open=is_open,
            )
        )

    def export_seats(self, course, groups, survey_questions, day):
        buffer = io.StringIO(newline="")
        writer = csv.writer(buffer)
        writer.writerow(
            [
                "좌석 번호",
                "응답 구분",
                "제출 순번",
                "응답 시각 (한국 시간)",
                "문항",
                "응답",
            ]
        )
        for group in groups:
            seat = csv_cell(group["seat"])
            sources = (
                ("사전 설문", group["survey"], survey_questions),
                ("강의평가", group["evaluation"], evaluation_questions(course)),
            )
            for label, rows, questions in sources:
                for number, (timestamp, answers) in enumerate(rows, start=1):
                    for question in questions:
                        if question.key != SEAT.key:
                            writer.writerow(
                                [
                                    seat,
                                    label,
                                    number,
                                    timestamp,
                                    question.title,
                                    csv_cell(answers.get(question.key, "")),
                                ]
                            )
        return self.send_csv(buffer, f"{course.slug}-seats-{day or 'all'}.csv")

    def export_csv(self, course, rows, *, evaluation=False, day=None):
        questions = (
            (SEAT, *evaluation_questions(course))
            if evaluation
            else survey_result_questions(course, rows)
        )
        buffer = io.StringIO(newline="")
        writer = csv.writer(buffer)
        writer.writerow(
            ["응답 시각 (한국 시간)", *(question.title for question in questions)]
        )
        for timestamp, answers in rows:
            values = [answers.get(question.key, "") for question in questions]
            for index, question in enumerate(questions):
                if not question.options:
                    values[index] = csv_cell(values[index])
            writer.writerow([timestamp, *values])
        suffix = f"evaluation-{day or 'all'}" if evaluation else "survey"
        return self.send_csv(buffer, f"{course.slug}-{suffix}.csv")

    def send_csv(self, buffer, filename):
        return self.send_content(
            buffer.getvalue().encode("utf-8-sig"),
            content_type="text/csv; charset=utf-8",
            headers=(("Content-Disposition", f'attachment; filename="{filename}"'),),
        )
