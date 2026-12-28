"""등록된 강의 맥락과 강의 원문을 읽는다."""

import json
import re
import threading
from collections import OrderedDict
from collections.abc import Iterable
from pathlib import Path

from app.schemas import (
    ConceptCard,
    LectureContext,
    LectureId,
    LectureSummary,
    PageRange,
)

LECTURES = Path(__file__).parents[2] / "data/lectures"
# 항목 하나에서 모델에 전달하는 강의 원문의 최대 글자 수
MAX_TEXT = 28000
_context_lock = threading.Lock()
_context_cache: OrderedDict[tuple[str, int, int], LectureContext] = OrderedDict()
_summary_cache: OrderedDict[tuple[str, int, int], LectureSummary] = OrderedDict()
_text_cache: OrderedDict[tuple[str, int, int], dict[int, str]] = OrderedDict()


def is_registered(lecture_id: LectureId) -> bool:
    return (LECTURES / f"{lecture_id}.json").exists()


def deck_path(lecture_id: LectureId) -> Path:
    return LECTURES / f"{lecture_id}.pdf"


def load_context(lecture_id: LectureId) -> LectureContext:
    path = LECTURES / f"{lecture_id}.json"
    if not path.exists():
        raise FileNotFoundError("강의 자료가 아직 등록되지 않은 강의입니다. 조교 대시보드의 '강의 자료 관리'에서 먼저 등록하세요.")
    stat = path.stat()
    key = (str(path), stat.st_mtime_ns, stat.st_size)
    with _context_lock:
        cached = _context_cache.get(key)
        if cached is not None:
            return cached
    context = LectureContext.model_validate_json(path.read_bytes())
    with _context_lock:
        _context_cache[key] = context
        _context_cache.move_to_end(key)
        while len(_context_cache) > 32:
            _context_cache.popitem(last=False)
    return context


def load_summary(lecture_id: LectureId) -> LectureSummary:
    path = LECTURES / f"{lecture_id}_summary.json"
    stat = path.stat()
    key = (str(path), stat.st_mtime_ns, stat.st_size)
    with _context_lock:
        cached = _summary_cache.get(key)
        if cached is not None:
            return cached
    summary = LectureSummary.model_validate_json(path.read_bytes())
    with _context_lock:
        _summary_cache[key] = summary
        _summary_cache.move_to_end(key)
        while len(_summary_cache) > 32:
            _summary_cache.popitem(last=False)
    return summary


def load_text(lecture_id: LectureId) -> dict[int, str]:
    """쪽 번호별 글자. 화면 캡처 안의 글자는 포함하지 않는다."""
    path = LECTURES / f"{lecture_id}_text.json"
    stat = path.stat()
    key = (str(path), stat.st_mtime_ns, stat.st_size)
    with _context_lock:
        cached = _text_cache.get(key)
        if cached is not None:
            return dict(cached)
    data = json.loads(path.read_text(encoding="utf-8"))
    parsed = {int(page): text for page, text in data.items()}
    with _context_lock:
        _text_cache[key] = parsed
        _text_cache.move_to_end(key)
        while len(_text_cache) > 32:
            _text_cache.popitem(last=False)
    return dict(parsed)


def words(text: str) -> set[str]:
    return {w.lower() for w in re.findall(r"[A-Za-z][A-Za-z0-9]*", text)}


def lecture_words(context: LectureContext, texts: dict[int, str]) -> set[str]:
    """강의 자료에 나온 영어 낱말. 제외한 쪽은 포함하지 않으며, 리포트에 적힌 도구가 강의에 있는지 확인할 때 사용한다."""
    excluded = {n for e in context.excluded for first, last in e.pages for n in range(first, last + 1)}
    kept = " ".join(text for page, text in texts.items() if page not in excluded)
    return words(context.model_dump_json(exclude={"excluded"})) | words(kept)


def practice_words(context: LectureContext) -> set[str]:
    return words(" ".join(tool for p in context.practices for tool in p.tools))


def page_label(ranges: Iterable[PageRange]) -> str:
    """[(80, 80), (82, 83)] -> '80, 82~83쪽'"""
    parts = [str(a) if a == b else f"{a}~{b}" for a, b in sorted(set(ranges))]
    return ", ".join(parts) + "쪽"


def catalog(context: LectureContext) -> str:
    lines = [f"{c.concept_id} ({c.period}교시) {c.title}: {c.summary}" for c in context.concepts]
    lines += [
        f"{p.practice_id} ({p.period}교시) {p.title}: {p.skill}. 바꿀 수 있는 것: {', '.join(p.swappable)}"
        for p in context.practices
    ]
    return "\n".join(lines)


def details(context: LectureContext, texts: dict[int, str], ids: Iterable[str]) -> str:
    """작성과 검증에 사용하는 강의 항목의 내용과 원문"""
    items = context.items()
    blocks = []
    for item_id in ids:
        item = items[item_id]
        lines = [f"## {item_id} {item.title} ({item.period}교시, {page_label(item.pages)})"]
        if isinstance(item, ConceptCard):
            lines.append(item.summary)
        else:
            lines.append(f"배우는 기술: {item.skill}")
            lines += [f"{n}단계: {step}" for n, step in enumerate(item.steps, 1)]
            lines.append(f"도구: {', '.join(item.tools)}")
            lines.append(f"바꿀 수 있는 것: {', '.join(item.swappable)}")
            if item.prerequisites:
                lines.append(f"미리 필요한 경험: {', '.join(item.prerequisites)}")
        if item.unconfirmed:
            lines.append(f"쓰지 말 것(강의 자료 안에서 서로 다름): {' / '.join(item.unconfirmed)}")
        source = "\n".join(
            texts[page] for a, b in item.pages for page in range(a, b + 1) if page in texts
        )
        lines.append(f"[강의 원문]\n{source[:MAX_TEXT]}")
        blocks.append("\n".join(lines))
    return "\n\n".join(blocks)
