import argparse
import csv
import html
import io
import json
import re
import secrets
import sqlite3
from collections import Counter
from contextlib import ExitStack, closing
from datetime import date, datetime, timedelta, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import parse_qs, urlencode, urlsplit

from questions import (
    COURSE_BY_SLUG,
    COURSES,
    LEGACY_PACE,
    SEAT,
    SEAT_LIMIT,
    evaluation_questions,
)

ROOT = Path(__file__).resolve().parent
KST = timezone(timedelta(hours=9))
SUBMISSION_ID = re.compile(r"[A-Za-z0-9_-]{32}")
CSS = ROOT / "styles.css"
DASHBOARD_CSS = ROOT / "dashboard.css"
LOCAL_DASHBOARD_ORIGINS = " ".join(
    f"http://{host}:{port}"
    for port in (5173, 4173, 5175)
    for host in ("localhost", "127.0.0.1")
)
TEXT_LIMIT = 600
RATING_LABELS = {
    "satisfaction": "전체 만족도",
    "clarity": "설명·예시",
    "usefulness": "활용 가능성",
}


def esc(value):
    return html.escape(str(value), quote=True)


def page(title, content, *, admin=False):
    brand = "AI 세미나 관리자" if admin else "AI 세미나"
    footer = "교수자용 응답 관리" if admin else "응답은 강의 준비와 개선에 활용됩니다."
    return f"""<!doctype html>
<html lang="ko">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>{esc(title)} | AI 세미나</title>
    <link rel="stylesheet" href="/styles.css">
</head>
<body>
    <a class="skip" href="#content">본문 바로가기</a>
    <header class="site-header">
        <div class="shell header-inner">
            <a class="brand" href="/"><span class="brand-icon" aria-hidden="true"></span>{brand}</a>
        </div>
    </header>
    <main id="content" class="shell">{content}</main>
    <footer class="site-footer">
        <div class="shell footer-inner">
            <span>{brand}</span>
            <span>{footer}</span>
        </div>
    </footer>
</body>
</html>"""


def landing_page(course, evaluation_open):
    if evaluation_open:
        evaluation_note = f"{len(evaluation_questions(course))}문항 · 약 2~3분"
        evaluation_link = '<a class="button primary" href="/evaluation">강의평가 시작하기 <span aria-hidden="true">→</span></a>'
    else:
        evaluation_note = "강의평가 접수가 마감되었습니다."
        evaluation_link = ""
    return page(
        course.title,
        f"""
    <section class="landing-hero">
        <div class="landing-copy">
            <p class="landing-label">사전 설문</p>
            <h1>{esc(course.title)}</h1>
            <p class="landing-description">{esc(course.description)}</p>
            <p class="landing-purpose">응답을 바탕으로 교수님이 강의 난이도와 실습 내용을 조정합니다.</p>
            <div class="landing-actions">
                <a class="button landing-start" href="/survey">설문 시작하기 <span aria-hidden="true">→</span></a>
                <span>{len(course.questions)}문항 · 약 1~2분</span>
            </div>
        </div>
        <div class="hero-art" aria-hidden="true">
            <span class="art-orbit"></span>
            <span class="art-sheet art-sheet-back"></span>
            <span class="art-sheet art-sheet-front"><i></i><i></i><i></i></span>
            <span class="art-star">✦</span>
        </div>
    </section>
    <section class="evaluation-entry" aria-labelledby="evaluation-title">
        <div>
            <h2 id="evaluation-title">강의평가</h2>
            <p>강의를 들으신 뒤 도움이 된 점과 다음 강의에 바라는 점을 남겨주세요.</p>
            <p class="evaluation-duration">{evaluation_note}</p>
        </div>
        {evaluation_link}
    </section>""",
    )


def valid_seat(value):
    return 1 <= len(value) <= SEAT_LIMIT and value.isascii() and value.isdecimal()


def evaluation_entry(course, seat="", *, error=False):
    seat_field = question_block(SEAT, None, seat, error)
    return page(
        "강의평가 시작",
        f"""
    <section class="message-panel narrow-panel seat-panel">
        <p class="tag">{esc(course.title)}</p>
        <h1>강의평가 시작</h1>
        <p>본인의 좌석 번호를 입력하면 평가 문항이 열립니다.</p>
        <form action="/evaluation/start" method="post">
            {seat_field}
            <button class="button primary" type="submit">평가 문항 열기</button>
        </form>
    </section>""",
    )


def question_block(question, position, selected, error):
    key = esc(question.key)
    extra = f'<span class="optional">선택 응답</span>' if not question.required else ""
    hint = (
        f'<p class="hint" id="{key}-hint">{esc(question.hint)}</p>'
        if question.hint
        else ""
    )
    if question.key == SEAT.key:
        error_text = f"좌석 번호를 {SEAT_LIMIT}자리 이내의 숫자로 입력해 주세요."
    elif question.options:
        error_text = "응답을 선택해 주세요."
    else:
        error_text = f"응답을 {TEXT_LIMIT}자 이내로 적어주세요."
    warning = (
        f'<p class="field-error" id="{key}-error">{error_text}</p>' if error else ""
    )
    descriptions = " ".join(
        value
        for value in (
            f"{key}-hint" if question.hint else "",
            f"{key}-error" if error else "",
        )
        if value
    )
    described_by = f' aria-describedby="{descriptions}"' if descriptions else ""
    required = " required" if question.required else ""
    number = (
        f'<span class="question-number">{position:02}</span>'
        if position is not None
        else ""
    )
    legend = f"<legend>{number}{esc(question.title)} {extra}</legend>"
    if question.key == SEAT.key:
        return f"""
        <fieldset class="question seat-question">
            {legend}{hint}{warning}
            <input type="text" name="{key}" inputmode="numeric" pattern="[0-9]+"
                   maxlength="{SEAT_LIMIT}" value="{esc(selected or "")}" autocomplete="off"
                   aria-label="{esc(question.title)}"{described_by} required>
        </fieldset>"""
    if not question.options:
        return f"""
        <fieldset class="question text-question"{described_by}>
            {legend}{hint}{warning}
            <textarea name="{key}" rows="4" maxlength="{TEXT_LIMIT}"{described_by}{required}
                      aria-label="{esc(question.title)}">{esc(selected or "")}</textarea>
            <p class="text-limit">최대 {TEXT_LIMIT}자</p>
        </fieldset>"""
    options = []
    for index, option in enumerate(question.options):
        checked = " checked" if selected == option else ""
        options.append(f"""
        <label class="choice">
            <input type="radio" name="{key}" value="{index}"{required}{checked}>
            <span>{esc(option)}</span>
        </label>""")
    if not question.required:
        checked = " checked" if not selected else ""
        options.append(f"""
        <label class="choice">
            <input type="radio" name="{key}" value=""{checked}>
            <span>응답하지 않음</span>
        </label>""")
    return f"""
    <fieldset class="question"{described_by}>
        {legend}{hint}{warning}
        <div class="choices">{"".join(options)}</div>
    </fieldset>"""


def survey_page(
    course, submission_id, answers=None, errors=(), *, evaluation=False, survey_round=1
):
    answers = answers or {}
    form_questions = evaluation_questions(course) if evaluation else course.questions
    form_name = "강의평가" if evaluation else "사전 설문"
    form_path = "/evaluation" if evaluation else "/survey"
    seat_note = ""
    if evaluation:
        seat = esc(answers[SEAT.key])
        hidden_field = f'<input type="hidden" name="{SEAT.key}" value="{seat}">'
        seat_note = f'<p class="seat-note">좌석 번호 <strong>{seat}</strong> <a href="/evaluation">좌석 다시 입력</a></p>'
    else:
        hidden_field = (
            f'<input type="hidden" name="survey_round" value="{survey_round}">'
        )
    duration = "2~3분" if evaluation else "1~2분"
    purpose = (
        "답변은 강의 개선과 교수님께 전달할 결과 보고서에 활용합니다."
        if evaluation
        else course.description
    )
    privacy = (
        "이름과 연락처 없이 응답합니다. 주관식에는 개인을 알아볼 수 있는 정보를 적지 말아주세요."
        if evaluation
        else "이름과 연락처 없이 응답합니다. 연령대는 건너뛸 수 있습니다."
    )
    questions = "".join(
        question_block(
            question, position, answers.get(question.key), question.key in errors
        )
        for position, question in enumerate(form_questions, start=1)
    )
    error_message = ""
    if errors:
        error_message = (
            '<p class="form-error" role="alert">표시된 문항의 응답을 확인해 주세요.</p>'
        )
    return page(
        f"{course.title} {form_name}",
        f"""
    <a class="back-link" href="/">← 강의 안내</a>
    <div class="survey-layout">
        <section class="survey-intro">
            <span class="tag">{esc(course.tag)} · {form_name}</span>
            <h1>{esc(course.title)}</h1>
            <p>{esc(purpose)}</p>
            {seat_note}
            <div class="survey-details">
                <strong>{len(form_questions)}문항 · 약 {duration}</strong>
                <p>{esc(privacy)}</p>
            </div>
        </section>
        <form class="survey-form" action="{form_path}" method="post">
            <input type="hidden" name="submission_id" value="{esc(submission_id)}">
            {hidden_field}{error_message}{questions}
            <div class="form-actions"><button class="button primary" type="submit">{"평가 제출" if evaluation else "응답 제출"}</button></div>
        </form>
    </div>""",
    )


def thanks(course, *, evaluation=False):
    title = "강의평가를 제출했습니다" if evaluation else "응답을 제출했습니다"
    details = (
        "소중한 의견을 남겨주셔서 감사합니다. 강의 개선에 활용하겠습니다."
        if evaluation
        else "참여해 주셔서 감사합니다. 보내주신 답변을 강의 준비에 반영하겠습니다."
    )
    return page(
        title,
        f"""
    <section class="message-panel">
        <span class="message-icon" aria-hidden="true">✓</span>
        <p class="tag">{esc(course.title)}</p>
        <h1>{title}</h1>
        <p>{details}</p>
    </section>""",
    )


def rating_average(question, counts):
    points = [
        (point, counts[label]) for point, label in enumerate(question.options, start=1)
    ]
    answered = sum(count for _, count in points)
    if answered:
        return sum(point * count for point, count in points) / answered
    return None


def result_breakdown(question, rows):
    counts = Counter(entry.get(question.key) for _, entry in rows)
    skipped = counts.pop(None, 0)
    labels = dict.fromkeys((*question.options, *counts))
    options = [(label, counts[label]) for label in labels]
    if skipped:
        options.append(("미응답", skipped))
    average = ""
    score = rating_average(question, counts) if question.scored else None
    if score is not None:
        average = (
            f'<p class="average-score">평균 <strong>{score:.2f}</strong> / 5점</p>'
        )
    breakdown = []
    for label, count in options:
        percent = round(count * 100 / len(rows))
        breakdown.append(f"""
        <li>
            <div class="result-label"><span>{esc(label)}</span><strong>{count}건 · {percent}%</strong></div>
            <progress value="{count}" max="{len(rows)}" aria-label="{esc(label)} {percent}%"></progress>
        </li>""")
    return f"""
    <section class="result-card">
        <h3>{esc(question.title)}</h3>
        {average}
        <ul>{"".join(breakdown)}</ul>
    </section>"""


def comments_card(question, comments):
    entries = "".join(f"<li>{esc(comment)}</li>" for comment in comments)
    content = (
        f'<ul class="comment-list">{entries}</ul>'
        if entries
        else "<p>작성된 의견이 없습니다.</p>"
    )
    return f"""
    <section class="result-card comment-card">
        <h3>{esc(question.title)}</h3>
        <p>의견 {len(comments)}건</p>
        {content}
    </section>"""


def survey_result_questions(course, rows):
    if any(LEGACY_PACE.key in answers for _, answers in rows):
        return (*course.questions, LEGACY_PACE)
    return course.questions


def render_results(course, rows, *, evaluation=False):
    if not rows:
        return '<div class="empty-state">아직 제출된 응답이 없습니다.</div>'
    if not evaluation:
        priority = {"pace": 0, "difficulty": 1}
        choices = (
            question
            for question in survey_result_questions(course, rows)
            if question.options
        )
        questions = sorted(choices, key=lambda question: priority.get(question.key, 2))
        return (
            '<div class="result-grid">'
            + "".join(result_breakdown(q, rows) for q in questions)
            + "</div>"
        )

    questions = evaluation_questions(course)
    distributions = "".join(result_breakdown(q, rows) for q in questions if q.options)
    comments = "".join(
        comments_card(
            question,
            [answers[question.key] for _, answers in rows if answers.get(question.key)],
        )
        for question in questions
        if not question.options
    )
    return f"""
    <section class="evaluation-results">
        <h3>문항별 응답 분포</h3>
        <div class="result-grid">{distributions}</div>
    </section>
    <section class="evaluation-results">
        <h3>주관식 의견</h3>
        <div class="result-grid comment-grid">{comments}</div>
    </section>"""


def evaluation_date_filter(location, day):
    value = day.isoformat() if day else ""
    return f"""
    <div class="date-filter">
        <form method="get" action="{location}">
            <label for="evaluation-date">응답 날짜 <small>한국 시간</small></label>
            <input id="evaluation-date" name="date" type="date" value="{value}" required>
            <button class="button primary" type="submit">조회</button>
        </form>
        <div class="date-shortcuts">
            <a class="button outline" href="{location}">오늘</a>
            <a class="button outline" href="{location}?date=all">전체 응답</a>
        </div>
    </div>"""


def admin_types(course, selected):
    links = (
        ("survey", "사전 설문", f"/admin/{course.slug}"),
        ("evaluation", "강의평가", f"/admin/evaluations/{course.slug}"),
        ("seats", "좌석별 응답", f"/admin/seats/{course.slug}"),
    )
    items = []
    for key, label, href in links:
        current = ' aria-current="page"' if key == selected else ""
        items.append(f'<a href="{href}"{current}>{label}</a>')
    return f'<nav class="admin-types" aria-label="응답 종류">{"".join(items)}</nav>'


def dashboard(
    course, counts, rows, *, evaluation=False, day=None, evaluation_open=True
):
    total = len(rows)
    form_name = "강의평가" if evaluation else "사전 설문"
    prefix = "/admin/evaluations" if evaluation else "/admin"
    date_query = f"?date={day or 'all'}" if evaluation else ""
    date_filter = (
        evaluation_date_filter(f"{prefix}/{course.slug}", day) if evaluation else ""
    )
    scope = (f" · {day} 응답" if day else " · 전체 기간") if evaluation else ""
    course_nav = []
    for entry in COURSES:
        selected = ' aria-current="page"' if entry == course else ""
        course_nav.append(f"""
        <a href="{prefix}/{entry.slug}{date_query}"{selected}>
            <span>{esc(entry.title)}</span><strong>{counts.get(entry.slug, 0)}건</strong>
        </a>""")
    actions = []
    intake_controls = ""
    if evaluation:
        state = "접수 중" if evaluation_open else "접수 마감"
        next_state = "close" if evaluation_open else "open"
        button_label = "접수 마감하기" if evaluation_open else "접수 시작하기"
        location = f"{prefix}/{course.slug}/status{date_query}"
        intake_controls = f"""
        <div class="intake-controls">
            <p>이 강의의 평가 접수 <strong>{state}</strong></p>
            <form action="{location}" method="post">
                <button class="button outline" name="state" value="{next_state}">{button_label}</button>
            </form>
        </div>"""
        actions.append(
            f'<a class="button primary" href="{prefix}/{course.slug}/report{date_query}">보고서 보기</a>'
        )
    else:
        actions.append(
            f'<a class="button outline" href="/admin/{course.slug}/reset">응답 초기화</a>'
        )
    if rows:
        actions.append(
            f'<a class="button outline" href="{prefix}/{course.slug}/csv{date_query}">CSV 다운로드</a>'
        )
    return page(
        f"{form_name} 응답 현황",
        f"""
    <div class="admin-heading">
        <h1>{form_name} 응답 현황</h1>
    </div>
    {admin_types(course, "evaluation" if evaluation else "survey")}
    {date_filter}
    <nav class="admin-courses" aria-label="강의 선택">{"".join(course_nav)}</nav>
    <section aria-labelledby="results-title">
        <div class="results-heading">
            <div><h2 id="results-title">{esc(course.title)}</h2><p>응답 {total}건{scope}</p></div>
            <div class="results-actions">{"".join(actions)}</div>
        </div>
        {intake_controls}
        {render_results(course, rows, evaluation=evaluation)}
    </section>""",
        admin=True,
    )


def seat_response_groups(survey_rows, evaluation_rows, seat_search):
    groups = {}
    search_key = seat_search.casefold()
    for category, entries in (("survey", survey_rows), ("evaluation", evaluation_rows)):
        for timestamp, answers in entries:
            seat = answers.get(SEAT.key, "").strip()
            key = seat.casefold()
            if search_key in key:
                group = groups.setdefault(
                    key, {"seat": seat, "survey": [], "evaluation": []}
                )
                group[category].append((timestamp, answers))
    return [groups[key] for key in sorted(groups, key=lambda key: (not key, key))]


def seat_entries(title, rows, questions):
    entries = []
    for timestamp, answers in rows:
        items = "".join(
            f"<dt>{esc(question.title)}</dt><dd>{esc(answers[question.key])}</dd>"
            for question in questions
            if question.key != SEAT.key and answers.get(question.key)
        )
        content = (
            f"<dl>{items}</dl>" if items else "<p>기록된 문항 응답이 없습니다.</p>"
        )
        display_time = timestamp[:19].replace("T", " ")
        entries.append(
            f'<article class="seat-entry"><p class="seat-time">{esc(display_time)}</p>{content}</article>'
        )
    details = "".join(entries) or "<p>응답 없음</p>"
    return f'<section class="seat-response"><h3>{title}</h3>{details}</section>'


def seat_dashboard(course, groups, survey_questions, day, days, seat_search):
    location = f"/admin/seats/{course.slug}"
    query = urlencode({"date": day or "all", "seat": seat_search})
    course_links = []
    for entry in COURSES:
        current = ' aria-current="page"' if entry == course else ""
        course_links.append(
            f'<a href="/admin/seats/{entry.slug}"{current}>{esc(entry.title)}</a>'
        )
    date_options = []
    for value in (*days, "all"):
        selected = " selected" if value == (str(day) if day else "all") else ""
        label = "전체 날짜" if value == "all" else value
        date_options.append(
            f'<option value="{esc(value)}"{selected}>{esc(label)}</option>'
        )

    cards = []
    evaluation_items = evaluation_questions(course)
    for group in groups:
        label = f"좌석 {esc(group['seat'])}" if group["seat"] else "좌석 번호 미기록"
        survey = group["survey"]
        evaluation = group["evaluation"]
        cards.append(f"""
        <details class="seat-group">
            <summary><strong>{label}</strong><span>사전 설문 {len(survey)}건 · 강의평가 {len(evaluation)}건</span></summary>
            <div class="seat-response-grid">
                {seat_entries("사전 설문", survey, survey_questions)}
                {seat_entries("강의평가", evaluation, evaluation_items)}
            </div>
        </details>""")
    seat_count = sum(bool(group["seat"]) for group in groups)
    total = sum(len(group["survey"]) + len(group["evaluation"]) for group in groups)
    export = (
        f'<a class="button outline" href="{location}/csv?{esc(query)}">좌석별 CSV 다운로드</a>'
        if groups
        else ""
    )
    results = (
        "".join(cards) or '<div class="empty-state">조건에 맞는 응답이 없습니다.</div>'
    )
    return page(
        "좌석별 응답",
        f"""
    <div class="admin-heading">
        <h1>좌석별 응답</h1>
    </div>
    {admin_types(course, "seats")}
    <nav class="admin-courses" aria-label="강의 선택">{"".join(course_links)}</nav>
    <div class="seat-filters">
        <form action="{location}" method="get">
            <label for="seat-date"><span>평가 날짜 <small>한국 시간</small></span>
                <select id="seat-date" name="date">{"".join(date_options)}</select>
            </label>
            <label for="seat-search">좌석 번호 검색
                <input type="search" id="seat-search" name="seat" value="{esc(seat_search)}"
                       inputmode="numeric" pattern="[0-9]+" maxlength="{SEAT_LIMIT}" placeholder="예 12">
            </label>
            <button class="button primary" type="submit">조회</button>
        </form>
        <p>같은 좌석 번호로 묶어 표시합니다. 날짜가 다르면 응답자가 다를 수 있습니다.</p>
    </div>
    <section aria-labelledby="seats-title">
        <div class="results-heading seat-results-heading">
            <div><h2 id="seats-title">{esc(course.title)}</h2><p>좌석 {seat_count}개 · 응답 {total}건</p></div>
            {export}
        </div>
        {results}
    </section>""",
        admin=True,
    )


def csv_cell(value):
    if value.lstrip().startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠")):
        return "'" + value
    return value


def survey_reset_page(course, reset_version, count):
    return page(
        "사전 설문 초기화",
        f"""
    <section class="message-panel narrow-panel">
        <h1>사전 설문 초기화</h1>
        <p>{esc(course.title)}</p>
        <p>현재 응답 {count}건. 초기화하면 이 강의에 접수된 현재 사전 설문 응답을 삭제합니다.</p>
        <form class="reset-actions" action="/admin/{course.slug}/reset" method="post">
            <input type="hidden" name="reset_version" value="{reset_version}">
            <a class="button outline" href="/admin/{course.slug}">취소</a>
            <button class="button primary" type="submit">초기화</button>
        </form>
    </section>""",
        admin=True,
    )


def evaluation_report(course, rows, day):
    if day:
        period = f"<span>응답 날짜 {day} (한국 시간)</span>"
    elif rows:
        first, last = rows[0][0][:10], rows[-1][0][:10]
        date_range = first if first == last else f"{first} ~ {last}"
        period = f"<span>전체 기간 · {esc(date_range)} (한국 시간)</span>"
    else:
        period = "<span>전체 기간</span>"
    scores = []
    for question in evaluation_questions(course):
        if question.scored:
            score = rating_average(
                question, Counter(answers.get(question.key) for _, answers in rows)
            )
            if score is not None:
                scores.append(f"""
                <div class="summary-score">
                    <span>{RATING_LABELS[question.key]}</span><strong>{score:.2f}</strong> / 5점
                </div>""")
    summary = ""
    if scores:
        summary = f'<section class="report-summary"><h3>핵심 요약</h3><div class="summary-scores">{"".join(scores)}</div></section>'
    location = f"/admin/evaluations/{course.slug}"
    query = f"?date={day or 'all'}"
    return page(
        "강의평가 결과 보고서",
        f"""
    <div class="report-tools">
        <a class="back-link" href="{location}{query}">← 강의평가 응답 현황</a>
        <p>브라우저 인쇄(Ctrl+P)에서 PDF로 저장할 수 있습니다.</p>
    </div>
    <article class="evaluation-report">
        <header class="report-heading">
            <h1>강의평가 결과 보고서</h1>
            <h2>{esc(course.title)}</h2>
            <div class="report-meta"><span>응답 {len(rows)}건</span>{period}</div>
        </header>
        {summary}
        {render_results(course, rows, evaluation=True)}
    </article>""",
        admin=True,
    )


def evaluation_is_open(db, slug):
    row = db.execute(
        "SELECT is_open FROM evaluation_intake WHERE course = ?", (slug,)
    ).fetchone()
    return row is None or bool(row[0])


def current_survey_round(db, slug):
    row = db.execute(
        "SELECT current_round FROM survey_rounds WHERE course = ?", (slug,)
    ).fetchone()
    return row[0] if row else 1


def initialize_database(database):
    database.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        for table in ("responses", "evaluations"):
            db.execute(f"""
                CREATE TABLE IF NOT EXISTS {table} (
                    submission_id TEXT PRIMARY KEY NOT NULL,
                    course TEXT NOT NULL,
                    submitted_at TEXT NOT NULL,
                    answers TEXT NOT NULL
                )
            """)
            db.execute(f"CREATE INDEX IF NOT EXISTS {table}_course ON {table} (course)")
        columns = {column[1] for column in db.execute("PRAGMA table_info(responses)")}
        if "survey_round" not in columns:
            db.execute(
                "ALTER TABLE responses ADD COLUMN survey_round INTEGER NOT NULL DEFAULT 1"
            )
        db.execute(
            "CREATE INDEX IF NOT EXISTS responses_course_round ON responses (course, survey_round)"
        )
        db.execute("""
            CREATE TABLE IF NOT EXISTS survey_rounds (
                course TEXT PRIMARY KEY NOT NULL,
                current_round INTEGER NOT NULL CHECK (current_round >= 1)
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS evaluation_intake (
                course TEXT PRIMARY KEY NOT NULL,
                is_open INTEGER NOT NULL CHECK (is_open IN (0, 1))
            )
        """)


class SurveyServer(ThreadingHTTPServer):
    def __init__(self, address, database, *, course=None, allow_dashboard=False):
        self.database = database
        self.course = course
        self.dashboard_mode = (
            allow_dashboard and course is None and address[0] == "127.0.0.1"
        )
        self.frame_ancestors = (
            LOCAL_DASHBOARD_ORIGINS if self.dashboard_mode else "'none'"
        )
        super().__init__(address, SurveyHandler)

    def connect(self):
        return sqlite3.connect(self.database)


class SurveyHandler(BaseHTTPRequestHandler):
    def send_content(
        self,
        body,
        status=HTTPStatus.OK,
        content_type="text/html; charset=utf-8",
        headers=(),
    ):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header(
            "Content-Security-Policy",
            f"default-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors {self.server.frame_ancestors}",
        )
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def redirect(self, location):
        self.send_content("", HTTPStatus.SEE_OTHER, headers=(("Location", location),))

    def message(self, title, details, status):
        is_admin_site = self.server.course is None
        home_label = "응답 현황으로" if is_admin_site else "강의 안내로"
        self.send_content(
            page(
                title,
                f"""
        <section class="message-panel">
            <h1>{esc(title)}</h1><p>{esc(details)}</p>
            <a class="button primary" href="/">{home_label}</a>
        </section>""",
                admin=is_admin_site,
            ),
            status,
        )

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
        if route == ["capture-test-health"] and getattr(self.server, "capture_test", False):
            role = self.server.course.slug if self.server.course else "admin"
            return self.send_content("lct-capture-test/" + role, content_type="text/plain")
        if route == ["styles.css"]:
            stylesheet = CSS.read_bytes()
            if self.server.dashboard_mode:
                stylesheet += b"\n" + DASHBOARD_CSS.read_bytes()
            return self.send_content(stylesheet, content_type="text/css; charset=utf-8")
        course = self.server.course
        if course is not None:
            if route in ([""], ["evaluation"]):
                with closing(self.server.connect()) as db:
                    is_open = evaluation_is_open(db, course.slug)
                if route == [""]:
                    return self.send_content(landing_page(course, is_open))
                if not is_open:
                    return self.closed_evaluation()
            if route == ["survey"]:
                seats = parse_qs(urlsplit(self.path).query).get(SEAT.key, [])
                seat = seats[0].strip() if len(seats) == 1 else ""
                initial_answers = {SEAT.key: seat} if valid_seat(seat) else None
                with closing(self.server.connect()) as db:
                    survey_round = current_survey_round(db, course.slug)
                return self.send_content(
                    survey_page(
                        course, secrets.token_urlsafe(24), initial_answers, survey_round=survey_round
                    )
                )
            if route == ["evaluation"]:
                return self.send_content(evaluation_entry(course))
            if route == ["thanks"]:
                return self.send_content(thanks(course))
            if route == ["evaluation", "thanks"]:
                return self.send_content(thanks(course, evaluation=True))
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
        if len(route) == 4 and route[1] == "evaluations" and route[2] in COURSE_BY_SLUG:
            if route[3] == "status":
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
                evaluation_entry(course, seat[:SEAT_LIMIT], error=True),
                HTTPStatus.BAD_REQUEST,
            )
        return self.send_content(
            survey_page(
                course, secrets.token_urlsafe(24), {SEAT.key: seat}, evaluation=True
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
                evaluation_entry(course, seat[:SEAT_LIMIT], error=True),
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
                survey_page(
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
                return self.send_content(survey_reset_page(course, active_round, count))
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
        return self.send_content(dashboard(course, counts, rows))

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
            seat_dashboard(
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
                return self.send_content(evaluation_report(course, rows, day))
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
            dashboard(
                course, counts, rows, evaluation=True, day=day, evaluation_open=is_open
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


def main():
    parser = argparse.ArgumentParser(description="AI 세미나 사전 설문 사이트")
    parser.add_argument(
        "--host", default="127.0.0.1", help="수강생 설문 사이트의 수신 주소"
    )
    parser.add_argument(
        "--admin-host", default="127.0.0.1", help="관리자 사이트의 수신 주소"
    )
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument(
        "--admin-only",
        action="store_true",
        help="대시보드용 관리자 사이트만 실행합니다.",
    )
    modes.add_argument("--capture-test", action="store_true", help="5175 로컬 테스트용 설문과 관리 화면")
    parser.add_argument(
        "--port",
        type=int,
        help="첫 설문 포트(기본 8000) 또는 --admin-only 관리자 포트(기본 8004)",
    )
    parser.add_argument("--db", type=Path)
    args = parser.parse_args()
    if args.capture_test:
        if args.host != "127.0.0.1" or args.admin_host != "127.0.0.1" or args.port is not None:
            parser.error("테스트 모드는 로컬 8100~8102, 8004 포트만 사용합니다.")
        port, admin_port = 8100, 8004
        if args.db is None:
            args.db = ROOT / "data" / "capture-test.sqlite3"
    elif args.admin_only:
        port = 8004 if args.port is None else args.port
        if not 1 <= port <= 65535:
            parser.error("--port 값은 1부터 65535 사이여야 합니다.")
        if args.admin_host != "127.0.0.1":
            parser.error(
                "대시보드용 관리자 사이트는 127.0.0.1에서만 실행할 수 있습니다."
            )
        admin_port = port
    else:
        port = 8000 if args.port is None else args.port
        if not 1 <= port <= 65535 - len(COURSES):
            parser.error("--port 값은 1부터 65532 사이여야 합니다.")
        admin_port = port + len(COURSES)
    if args.db is None:
        args.db = ROOT / "data" / "responses.sqlite3"
    initialize_database(args.db)

    with ExitStack() as stack:
        surveys = [
            stack.enter_context(
                SurveyServer((args.host, port + index), args.db, course=course)
            )
            for index, course in enumerate(() if args.admin_only else COURSES)
        ]
        admin = stack.enter_context(
            SurveyServer(
                (args.admin_host, admin_port), args.db, allow_dashboard=args.admin_only or args.capture_test
            )
        )
        for site in [admin, *surveys]:
            site.capture_test = args.capture_test
        for server in surveys:
            worker = Thread(target=server.serve_forever, daemon=True)
            worker.start()
            stack.callback(worker.join)
            stack.callback(server.shutdown)
            print(
                f"{server.course.title} http://{args.host}:{server.server_port}/",
                flush=True,
            )

        admin_host = "localhost" if args.admin_host == "127.0.0.1" else args.admin_host
        print(f"관리자 사이트 http://{admin_host}:{admin.server_port}/", flush=True)
        try:
            admin.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
