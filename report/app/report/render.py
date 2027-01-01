"""리포트를 HTML과 PDF로 변환한다. 모델은 사용하지 않는다."""

import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from functools import lru_cache
from pathlib import Path

from jinja2 import Environment, FileSystemLoader, StrictUndefined
from markupsafe import Markup, escape
from pypdf import PdfReader

from app.lecture.context import load_context, load_summary, page_label
from app.questions import title
from app.report.spec import EXERCISE_LEVEL
from app.report.write import SCOPE_LABELS, id_pattern
from app.schemas import LectureId, LectureSummary, PracticeCard, ReportContent, Slot, StoredReport
from app.settings import where

REPORT_NAME, SUMMARY_NAME = "실무 적용 리포트", "강의 요약"
TEMPLATES = Path(__file__).parents[2] / "templates"
# 요약을 제외한 쪽수(시나리오와 활용 방법, 프롬프트와 과제)
BODY_PAGES = 2
# 정해진 쪽수를 넘으면 순서대로 적용하는 축소 비율
ZOOMS = (1.0, 0.96, 0.92, 0.88)
MARKS = "①②③④"
# 여러 리포트를 동시에 만들어도 요약의 쪽 나누기는 한 번만 계산한다.
LAYOUT_LOCK = threading.Lock()
SCENARIO_PAGE_END = "가상예시"

BROWSERS = (
    "google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
)  # fmt: skip


class RenderError(RuntimeError):
    """PDF를 만들지 못한 경우의 오류"""


def mark(pattern: str, tag: str, text: str) -> Markup:
    """이스케이프한 글에서 pattern과 일치하는 부분만 태그로 감싼다."""
    return Markup(re.sub(pattern, tag, str(escape(text))))


_cache_lock = threading.Lock()
_pdf_semaphore = threading.BoundedSemaphore(2)
RENDER_DEADLINE_SECONDS = 95.0
_cached_env: Environment | None = None
_cached_css: dict[tuple[str, int, int], Markup] = {}


def _read_css(path: Path) -> Markup:
    stat = path.stat()
    key = (str(path), stat.st_mtime_ns, stat.st_size)
    with _cache_lock:
        cached = _cached_css.get(key)
        if cached is not None:
            return cached
    value = Markup(path.read_text(encoding="utf-8"))
    with _cache_lock:
        if len(_cached_css) >= 32:
            _cached_css.clear()
        _cached_css[key] = value
    return value


def environment() -> Environment:
    global _cached_env
    with _cache_lock:
        if _cached_env is None:
            env = Environment(
                loader=FileSystemLoader(TEMPLATES),
                autoescape=True,
                undefined=StrictUndefined,
                trim_blocks=True,
                lstrip_blocks=True,
            )
            env.filters["blanks"] = lambda s: mark(r"\[\[(.+?)\]\]", r"<u>\1</u>", s)
            env.filters["quoted"] = lambda s: mark(r"(“[^”]+”)", r'<span class="value">\1</span>', s)
            env.filters["unquote"] = lambda s: s.strip("\"'“”‘’ ")
            _cached_env = env
        return _cached_env


# '강의'로 바꾼 뒤에 맞지 않는 조사
PARTICLES = {"은": "는", "이": "가", "을": "를", "과": "와", "으로": "로"}


def without_ids(value, ids: str):
    """저장된 글에 남은 내부 번호를 수강생이 읽을 수 있게 '강의'로 바꾼다."""
    if isinstance(value, dict):
        return {k: v if k.endswith(("_id", "_ids")) else without_ids(v, ids) for k, v in value.items()}
    if isinstance(value, list):
        return [without_ids(v, ids) for v in value]
    if not isinstance(value, str):
        return value
    several = rf"{ids}(?:\s*[,·]\s*{ids})*"
    cleaned = re.sub(rf"\s*\({several}\)", "", value)
    return re.sub(
        rf"(?:개념\s*)?{several}(?:(은|이|을|과|으로)(?![가-힣]))?",
        lambda m: "강의" + PARTICLES.get(m[1], ""),
        cleaned,
    )


def to_html(report: StoredReport, zoom: float = 1.0, font: str = "") -> str:
    """font는 글꼴의 주소이며, 비어 있으면 로컬 파일을 사용한다."""
    lecture_id = report.persona.lecture_id
    context = load_context(lecture_id)
    items = context.items()
    practice = items[report.practice_id]
    assert isinstance(practice, PracticeCard)

    def step_pages(step: int) -> str:
        return page_label([practice.step_pages[step - 1]])

    evidence = {e.evidence_id: e for e in report.evidence}
    ids = id_pattern([*items, *evidence])
    content = ReportContent.model_validate(without_ids(report.content.model_dump(), ids))
    cases = []
    for number, case in enumerate(content.scenario.cases, 1):
        source = evidence[case.evidence_id]
        cases.append(
            {
                "number": number,
                "organization": case.organization,
                "body": case.body,
                "label": f"{SCOPE_LABELS[source.scope]} 사례" if source.scope != "same" else "",
                "url": source.url if source.url.startswith(("http://", "https://")) else "",
                "source": f"{source.publisher or source.title} {source.published}".strip(),
            }
        )
    return environment().get_template("report.html.j2").render(
        c=content,
        who=" / ".join([*report.persona.answered, f"{report.persona.level} 수준"]),
        doc_name=REPORT_NAME,
        lecture_title=context.title,
        parts=report_layout(report),
        names=without_ids(report.step_names, ids),
        prerequisites=practice.prerequisites,
        guide=EXERCISE_LEVEL[report.persona.level].guide,
        marks=MARKS,
        cases=cases,
        method_label=SCOPE_LABELS[report.method_scope],
        period=lambda item_id: items[item_id].period,
        pages=lambda ids: page_label(r for i in ids for r in items[i].pages),
        step_pages=step_pages,
        page_label=page_label,
        zoom=zoom,
        held=report.held,
        **look(lecture_id, font),
    )


def look(lecture_id: LectureId, font: str) -> dict:
    """글꼴, 모양, 강의별 색상"""
    return {
        "font": font or (TEMPLATES / "fonts/PretendardVariable.ttf").as_uri(),
        "css": _read_css(TEMPLATES / "report.css"),
        "theme": _read_css(TEMPLATES / f"themes/{lecture_id}.css"),
    }


def summary_html(
    lecture_id: LectureId,
    summary: LectureSummary,
    font: str = "",
    parts: list[LectureSummary] | None = None,
    alone: bool = False,
) -> str:
    """요약만 HTML로 만든다. parts는 쪽별 내용이며 비어 있으면 자동으로 나눈다.

    alone이면 요약본만 받는 수강생을 위한 형식으로 만든다.
    """
    return environment().get_template("summary_preview.html.j2").render(
        lecture_title=title(lecture_id),
        parts=parts or summary_layout(lecture_id, summary),
        who="" if alone else "산업 / 직무 / 해당 수준",
        doc_name=SUMMARY_NAME if alone else REPORT_NAME,
        held=False,
        page_label=page_label,
        **look(lecture_id, font),
    )


def summary_layout(lecture_id: LectureId, summary: LectureSummary) -> list[LectureSummary]:
    """요약을 쪽별로 나눈다. 교시나 용어 정리의 중간에서는 나누지 않는다."""
    with LAYOUT_LOCK:
        parts = _layout(lecture_id, summary.model_dump_json())
    return [LectureSummary.model_validate_json(part) for part in parts]


@lru_cache(maxsize=32)
def _layout(lecture_id: LectureId, summary: str) -> tuple[str, ...]:
    """실제 인쇄 결과로 쪽을 나눈다. 요약은 리포트마다 동일하므로 결과를 캐시한다."""
    whole = LectureSummary.model_validate_json(summary)
    parts: list[LectureSummary] = []

    def fits(part: LectureSummary) -> bool:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            html = Path(folder) / "summary.html"
            # 둘째 쪽부터는 머리글이 다르므로 앞쪽을 함께 넣어 실제 모양으로 확인한다.
            html.write_text(summary_html(lecture_id, whole, parts=[*parts, part]), encoding="utf-8")
            return print_pdf(html, html.with_suffix(".pdf"), find_browser()) == len(parts) + 1

    rows, words = whole.rows, whole.words
    while rows or words:
        if not rows or fits(LectureSummary(rows=rows, words=words)):
            parts.append(LectureSummary(rows=rows, words=words))
            break
        count = len(rows)
        while count > 1 and not fits(LectureSummary(rows=rows[:count], words=[])):
            count -= 1
        parts.append(LectureSummary(rows=rows[:count], words=[]))
        rows = rows[count:]
    # 마지막 쪽이 비어 보이지 않도록 앞쪽의 교시를 나눈다. 용어 정리는 한두 교시 분량으로 계산한다.
    if len(parts) > 1:
        last = parts.pop()
        before = parts.pop()
        together = before.rows + last.rows
        half = min(len(before.rows), (len(together) + 2) // 2)
        even = LectureSummary(rows=together[half:], words=last.words)
        parts.append(LectureSummary(rows=together[:half], words=[]))
        if not fits(even):
            parts[-1], even = before, last
        parts.append(even)
    return tuple(part.model_dump_json() for part in parts or [whole])


def summary_fits(lecture_id: LectureId, summary: LectureSummary) -> bool:
    """요약이 목표한 한 쪽에 들어가는지 확인한다."""
    return len(summary_layout(lecture_id, summary)) == 1


def report_layout(report: StoredReport) -> list[LectureSummary]:
    return summary_layout(report.persona.lecture_id, load_summary(report.persona.lecture_id))


def page_limit(report: StoredReport) -> int:
    """리포트의 최대 쪽수. 요약이 늘어난 만큼 함께 늘어난다."""
    return len(report_layout(report)) + BODY_PAGES


def find_browser() -> str:
    for name in (os.environ.get("BROWSER_PATH", "").strip(), *BROWSERS):
        if name and (path := shutil.which(name)):
            return path
    raise RenderError(
        f"PDF를 만들 Chrome이나 Edge를 찾지 못했습니다. {where('BROWSER_PATH')}에 위치를 적어 주세요."
    )


def print_pdf(html: Path, pdf: Path, browser: str, timeout: float = 90) -> int:
    """HTML을 PDF로 변환하고 쪽수를 반환한다."""
    pdf.unlink(missing_ok=True)
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as profile:
        command = [
            browser,
            "--headless",
            "--disable-gpu",
            "--no-first-run",
            "--no-pdf-header-footer",
            # 실행 중인 브라우저와 프로필이 섞이지 않도록 한다.
            f"--user-data-dir={profile}",
            f"--print-to-pdf={pdf.resolve()}",
            html.resolve().as_uri(),
        ]
        if sys.platform == "linux" and os.geteuid() == 0:
            command.insert(1, "--no-sandbox")
        effective_timeout = max(5.0, float(timeout))
        deadline = time.monotonic() + effective_timeout
        if not _pdf_semaphore.acquire(timeout=effective_timeout):
            raise RenderError(f"PDF 변환 대기 시간이 {int(effective_timeout)}초를 넘었습니다.")
        try:
            remaining = max(1.0, deadline - time.monotonic())
            result = subprocess.run(command, capture_output=True, timeout=remaining)
        except subprocess.TimeoutExpired as e:
            raise RenderError(f"브라우저가 {int(effective_timeout)}초 안에 PDF를 만들지 못했습니다.") from e
        finally:
            _pdf_semaphore.release()
    if not pdf.exists():
        raise RenderError(f"PDF를 만들지 못했습니다.\n{result.stderr.decode(errors='replace')[-500:]}")
    return len(PdfReader(pdf).pages)


def overflowing(report: StoredReport) -> list[Slot]:
    """최대로 축소해도 정해진 쪽을 넘치는 칸을 찾는다."""
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
        out = Path(folder) / "report"
        pages = render(report, out)
        if pages <= page_limit(report):
            return []
        texts = [page.extract_text() or "" for page in PdfReader(out.with_suffix(".pdf")).pages]
    # 시나리오와 활용 방법 쪽의 마지막 문구가 있는 위치로 넘친 쪽을 확인한다.
    # 요약은 미리 쪽을 나누므로 확인하지 않는다.
    first = len(report_layout(report))
    end = next((n for n, t in enumerate(texts) if SCENARIO_PAGE_END in t.replace(" ", "")), first)
    slots: list[Slot] = ["scenario", "method"] if end > first else []
    if pages - end - 1 > 1:
        slots += ["method", "exercise"]
    return list(dict.fromkeys(slots))


def render(report: StoredReport, out: Path, deadline_seconds: float = RENDER_DEADLINE_SECONDS) -> int:
    """out 이름으로 .html과 .pdf를 만들고 쪽수를 반환한다."""
    browser = find_browser()
    out.parent.mkdir(parents=True, exist_ok=True)
    html, pdf = out.with_suffix(".html"), out.with_suffix(".pdf")
    deadline = time.monotonic() + max(5.0, float(deadline_seconds))
    pages = 0
    for zoom in ZOOMS:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RenderError("PDF 렌더링 제한 시간을 초과했습니다.")
        html.write_text(to_html(report, zoom), encoding="utf-8")
        pages = print_pdf(html, pdf, browser, timeout=min(90.0, remaining))
        if pages <= page_limit(report):
            break
    return pages
