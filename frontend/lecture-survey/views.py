"""설문 및 관리자 화면의 HTML 렌더링."""

import html
from collections import Counter
from urllib.parse import urlencode

from survey.questions import (
    COURSES,
    SEAT,
    SEAT_LIMIT,
    evaluation_questions,
)
from survey.results import (
    TEXT_LIMIT,
    rating_average,
    survey_result_questions,
)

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
    extra = '<span class="optional">선택 응답</span>' if not question.required else ""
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


def message(title, details, *, admin=False):
    home_label = "응답 현황으로" if admin else "강의 안내로"
    return page(
        title,
        f"""
        <section class="message-panel">
            <h1>{esc(title)}</h1><p>{esc(details)}</p>
            <a class="button primary" href="/">{home_label}</a>
        </section>""",
        admin=admin,
    )
