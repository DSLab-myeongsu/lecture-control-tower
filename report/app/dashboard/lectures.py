"""강의 자료 관리 화면의 데이터와 요청을 처리한다."""

import re
from _thread import LockType, RLock
from pathlib import Path

from app.lecture import context as registered
from app.lecture.context import is_registered, load_context, load_summary, page_label
from app.lecture.deck import pages_in, spans
from app.lecture.draft import Card, body, moved, must_rewrite, with_revisions
from app.lecture.manage import LECTURE_IDS, LectureDesk, LectureError
from app.pipeline import is_current
from app.questions import title
from app.schemas import (
    ConceptCard,
    ExcludedPages,
    LectureContext,
    LectureDraft,
    LectureId,
    LectureSummary,
    PageRange,
    PracticeCard,
    StoredReport,
    SummaryRow,
    SummaryWord,
)
from app.store import Store

KINDS = {
    "new": ("in_progress", "새로 생김"),
    "edited": ("pending", "내용 바뀜"),
    "same": ("completed", "정리한 내용은 그대로"),
    "removed": ("cancelled", "없어짐"),
}
BY_HAND = "담당자가 뺀 쪽"

# 화면에 표시하고 수정하는 칸의 key, 이름, 줄 수
CONCEPT_FIELDS = (("title", "이름", 1), ("summary", "내용", 3), ("unconfirmed", "서로 달라 확인이 필요한 곳", 2), ("pages", "쪽", 1))
PRACTICE_FIELDS = (
    ("title", "이름", 1),
    ("skill", "배우는 기술", 1),
    ("steps", "단계", 6),
    ("tools", "도구", 3),
    ("swappable", "바꿀 수 있는 것", 3),
    ("prerequisites", "미리 필요한 경험", 2),
    ("unconfirmed", "서로 달라 확인이 필요한 곳", 2),
    ("pages", "쪽", 1),
)
ROW_FIELDS = (
    ("name", "교시 이름", 1),
    ("headline", "핵심 문장", 1),
    ("body", "오늘 배운 내용", 4),
    ("flow", "순서", 1),
    ("points", "핵심 포인트", 3),
    ("pages", "핵심 개념 페이지", 1),
)


# 화면 입력과 데이터의 변환


def parse_pages(text: str) -> list[PageRange]:
    """'80, 82~83쪽' -> [(80, 80), (82, 83)]"""
    found = []
    for part in filter(None, (p.strip() for p in text.replace("쪽", "").split(","))):
        match = re.fullmatch(r"(\d{1,4})(?:\s*[~\-]\s*(\d{1,4}))?", part)
        first, last = (int(match[1]), int(match[2] or match[1])) if match else (0, 0)
        if not 1 <= first <= last:
            raise LectureError(f"쪽 번호를 '80, 82~83'처럼 적어 주세요: {part}")
        found.append((first, last))
    if not found:
        raise LectureError("쪽 번호가 비어 있습니다.")
    return spans(pages_in(found))


def lines(text: str) -> list[str]:
    return [line.strip() for line in text.splitlines() if line.strip()]


def shown(thing: Card | SummaryRow, name: str) -> str:
    if name == "steps" and isinstance(thing, PracticeCard):
        return "\n".join(
            f"{page_label([pages])}: {step}" for step, pages in zip(thing.steps, thing.step_pages, strict=True)
        )
    value = getattr(thing, name)
    if name == "pages":
        return page_label(value) if value else ""
    if name == "flow":
        return " → ".join(value)
    return "\n".join(value) if isinstance(value, list) else value


def read_steps(text: str) -> dict:
    steps, pages = [], []
    for line in lines(text):
        place, colon, step = line.partition(":")
        found = parse_pages(place) if colon else []
        if len(found) != 1 or not step.strip():
            raise LectureError(f"실습의 단계를 '108쪽: 계정을 만든다'처럼 적어 주세요: {line}")
        steps.append(step.strip())
        pages.append(found[0])
    if not steps:
        raise LectureError("실습의 단계가 비어 있습니다.")
    return {"steps": steps, "step_pages": pages}


def read_field(name: str, text: str) -> dict:
    match name:
        case "pages":
            return {"pages": parse_pages(text)}
        case "steps":
            return read_steps(text)
        case "flow":
            return {"flow": [w.strip() for w in re.split(r"→|\n", text) if w.strip()]}
        case "points" | "tools" | "swappable" | "prerequisites" | "unconfirmed":
            return {name: lines(text)}
    if not text.strip():
        raise LectureError("비어 있는 칸이 있습니다. 이름과 내용을 적어 주세요.")
    return {name: " ".join(text.split())}


def fields_of(card: Card):
    return CONCEPT_FIELDS if isinstance(card, ConceptCard) else PRACTICE_FIELDS


def apply_form(draft: LectureDraft, form: dict[str, str], old: LectureContext | None) -> LectureDraft:
    """화면에서 수정한 내용을 초안에 반영한다. 화면에 없던 항목은 유지한다."""
    cards = draft.context.items()
    before = old.items() if old else {}
    items = []
    for change in draft.items:
        i = change.item_id
        if i not in cards or f"{i}.title" not in form:
            items.append(change)
            continue
        if change.kind == "new" and form.get(f"{i}.drop"):
            del cards[i]
            continue
        card = cards[i]
        update = {}
        for name, _, _ in fields_of(card):
            update |= read_field(name, form.get(f"{i}.{name}", ""))
        new = type(card).model_validate(card.model_dump() | update)
        if change.kind != "new":
            rewrite = bool(form.get(f"{i}.rewrite")) or must_rewrite(before[i], new)
            kind = "edited" if rewrite or change.kind == "edited" or body(new) != body(card) else "same"
            change = change.model_copy(update={"rewrite": rewrite, "kind": kind})
        cards[i] = new
        items.append(change)

    covered = {p for c in cards.values() for p in pages_in(c.pages)}
    excluded = [
        ExcludedPages(pages=spans(left), reason=e.reason)
        for e in draft.context.excluded
        if (left := set(pages_in(e.pages)) - covered)
    ]
    known = covered | {p for e in excluded for p in pages_in(e.pages)}
    if missing := set(range(1, draft.context.page_count + 1)) - known:
        excluded.append(ExcludedPages(pages=spans(missing), reason=BY_HAND))
    context = LectureContext.model_validate(
        draft.context.model_dump()
        | {
            "concepts": [c.model_dump() for c in cards.values() if isinstance(c, ConceptCard)],
            "practices": [c.model_dump() for c in cards.values() if isinstance(c, PracticeCard)],
            "excluded": [e.model_dump() for e in excluded],
        }
    )

    rows = []
    for row in draft.summary.rows:
        if f"row{row.period}.name" in form:
            update = {}
            for name, _, _ in ROW_FIELDS:
                update |= read_field(name, form.get(f"row{row.period}.{name}", ""))
            row = SummaryRow.model_validate(row.model_dump() | update)
            if outside := [p for p in pages_in(row.pages) if p > context.page_count]:
                raise LectureError(f"{row.period}교시 요약에 강의 자료에 없는 쪽이 있습니다: {outside}")
        rows.append(row)
    words = draft.summary.words
    if "words.all" in form:
        pairs = [line.partition(":") for line in lines(form["words.all"])]
        if wrong := [w for w, _, meaning in pairs if not w.strip() or not meaning.strip()]:
            raise LectureError(f"용어를 '프롬프트: AI에게 주는 지시문'처럼 적어 주세요: {wrong[0]}")
        words = [SummaryWord(word=w.strip(), meaning=meaning.strip()) for w, _, meaning in pairs]
    return draft.model_copy(update={"context": context, "items": items, "summary": LectureSummary(rows=rows, words=words)})


# 화면에 표시할 데이터


def slide_pairs(draft: LectureDraft, card: Card | None, before: Card | None) -> list[tuple[int | None, int | None]]:
    """비교할 이전 쪽과 새 쪽. 바뀌지 않은 쪽은 제외한다."""
    pages = pages_in(card.pages) if card else []
    if draft.diff is None:
        return [(None, p) for p in pages]
    to_old = {new: old for old, new in draft.diff.pairs.items()}
    touched = {*draft.diff.changed, *draft.diff.added}
    pairs = [(to_old.get(p), p) for p in pages if p in touched]
    return pairs + [(p, None) for p in (pages_in(before.pages) if before else []) if p in set(draft.diff.removed)]


def item_views(draft: LectureDraft, old: LectureContext | None) -> list[dict]:
    cards, before = draft.context.items(), old.items() if old else {}
    views = []
    for change in draft.items:
        card, previous = cards.get(change.item_id), before.get(change.item_id)
        # 쪽 번호만 바뀐 내용이 변경으로 표시되지 않도록 이전 내용도 새 번호로 바꿔 비교한다.
        same_pages = moved(previous, draft.diff.pairs) if previous and draft.diff else None
        fields = []
        for name, label, size in fields_of(card or previous):
            value = shown(card, name) if card else ""
            earlier = shown(previous, name) if previous else ""
            differs = bool(card and same_pages) and shown(same_pages, name) != value
            if name == "unconfirmed" and not value and not earlier:
                size = 1
            fields.append({"name": name, "label": label, "size": max(size, value.count("\n") + 1), "value": value, "old": earlier, "differs": differs})
        tone, status = KINDS[change.kind]
        main = card or previous
        views.append(
            {
                "id": change.item_id,
                "kind": change.kind,
                "tone": tone,
                "status": status,
                "type": "개념" if isinstance(main, ConceptCard) else "실습",
                "period": main.period,
                "title": main.title,
                "reason": change.reason,
                "rewrite": change.rewrite,
                "fields": fields,
                "slides": slide_pairs(draft, card, previous),
                "order": (main.period, change.kind == "removed", main.pages[0]),
            }
        )
    return sorted(views, key=lambda v: v.pop("order"))


def row_views(draft: LectureDraft, old: LectureSummary | None) -> list[dict]:
    before = {r.period: r for r in old.rows} if old else {}
    return [
        {
            "period": row.period,
            "name": row.name,
            "changed": row.period in draft.rows,
            "reason": draft.rows.get(row.period, ""),
            "fields": [
                {
                    "name": name,
                    "label": label,
                    "size": size,
                    "value": (value := shown(row, name)),
                    "old": (earlier := shown(before[row.period], name) if row.period in before else ""),
                    "differs": row.period in draft.rows and name != "pages" and bool(earlier) and value != earlier,
                }
                for name, label, size in ROW_FIELDS
            ],
        }
        for row in draft.summary.rows
    ]


def shifted_items(draft: LectureDraft, old: LectureContext | None) -> list[tuple[str, str, str]]:
    """쪽 번호만 바뀐 항목의 이름, 이전 쪽, 새 쪽"""
    if old is None:
        return []
    touched, cards = {c.item_id for c in draft.items}, draft.context.items()
    return [
        (card.title, page_label(card.pages), page_label(cards[i].pages))
        for i, card in old.items().items()
        if i not in touched and i in cards and cards[i].pages != card.pages
    ]


def word_lines(summary: LectureSummary) -> str:
    return "\n".join(f"{w.word}: {w.meaning}" for w in summary.words)


class LecturePages:
    def __init__(
        self,
        desk: LectureDesk,
        store: Store,
        learners: dict[str, list[str]],
        learners_lock: LockType | RLock | None = None,
    ):
        self.desk, self.store, self.learners = desk, store, learners
        self.learners_lock = learners_lock

    def reports(self, lecture_id: str) -> list[StoredReport]:
        return [r for r in self.store.all_reports() if r.persona.lecture_id == lecture_id]

    def outdated(self, lecture_id: str, reports: list[StoredReport] | None = None) -> list[StoredReport]:
        """강의 자료가 바뀌어 다시 만들어야 하는 리포트"""
        if not is_registered(lecture_id):
            return []
        context = load_context(lecture_id)
        target = self.reports(lecture_id) if reports is None else reports
        return [r for r in target if not is_current(r, context)]

    def receivers(self, reports: list[StoredReport]) -> list[str]:
        if self.learners_lock is not None:
            with self.learners_lock:
                return sorted({name for r in reports for name in self.learners.get(r.group_id, [])})
        return sorted({name for r in reports for name in self.learners.get(r.group_id, [])})

    def cards(self) -> list[dict]:
        grouped: dict[str, list[StoredReport]] = {lecture_id: [] for lecture_id in LECTURE_IDS}
        for report in self.store.all_reports():
            if report.persona.lecture_id in grouped:
                grouped[report.persona.lecture_id].append(report)
        return [self.card(lecture_id, reports=grouped[lecture_id]) for lecture_id in LECTURE_IDS]

    def card(self, lecture_id: LectureId, reports: list[StoredReport] | None = None) -> dict:
        context = load_context(lecture_id) if is_registered(lecture_id) else None
        lecture_reports = self.reports(lecture_id) if reports is None else reports
        job, old = self.desk.jobs.get(lecture_id), self.outdated(lecture_id, reports=lecture_reports)
        return {
            "id": lecture_id,
            "title": title(lecture_id),
            "state": self.desk.state(lecture_id),
            "job": {"name": job.name, "log": job.log, "error": job.error} if job else None,
            "registered": {
                "pages": context.page_count,
                "concepts": len(context.concepts),
                "practices": len(context.practices),
            }
            if context
            else None,
            "reports": len(lecture_reports),
            "outdated": len(old),
            "remake": len(self.receivers(old)),
        }

    def detail(self, lecture_id: str) -> dict:
        """강의 상세 화면의 데이터. 초안이 있으면 이전 내용과 비교할 수 있도록 구성한다."""
        # 등록되지 않은 강의는 여기서 오류로 처리한다.
        self.desk.place(lecture_id)
        view = self.card(lecture_id) | {"fileName": self.desk.file_name(lecture_id), "samePages": None, "draft": None}
        if view["state"] == "confirm" and (diff := self.desk.to_confirm(lecture_id)):
            view["samePages"] = len(diff.pairs) - len(diff.changed)
        if view["state"] == "ready" and (draft := self.desk.draft(lecture_id)):
            view["draft"] = self.draft_view(draft)
        return view

    def draft_view(self, draft: LectureDraft) -> dict:
        lecture_id = draft.lecture_id
        old = load_context(lecture_id) if is_registered(lecture_id) else None
        old_summary = load_summary(lecture_id) if old else None
        after = with_revisions(draft.context, old, draft.items)
        alive = [r for r in self.reports(lecture_id) if old and is_current(r, old)]
        affected = [r for r in alive if not is_current(r, after)]
        diff = draft.diff
        return {
            "createdAt": draft.created_at.isoformat(),
            "fits": draft.fits,
            "warnings": draft.warnings,
            "cost": draft.cost_usd,
            "pages": draft.context.page_count,
            "concepts": len(draft.context.concepts),
            "practices": len(draft.context.practices),
            "diff": {
                "changed": len(diff.changed),
                "added": len(diff.added),
                "removed": len(diff.removed),
                "shifted": len(diff.shifted),
            }
            if diff
            else None,
            "rows": row_views(draft, old_summary),
            "words": {
                "changed": draft.words_changed,
                "value": word_lines(draft.summary),
                "old": word_lines(old_summary) if old_summary else "",
            },
            "items": item_views(draft, old),
            "shifted": shifted_items(draft, old),
            "affected": len(affected),
            "affectedLearners": self.receivers(affected),
            "kept": len(alive) - len(affected),
            "excluded": [(page_label(e.pages), e.reason) for e in draft.context.excluded],
        }

    def edit(self, form: dict[str, str]) -> LectureDraft:
        lecture_id = form.get("lecture", "")
        draft = self.desk.draft(lecture_id) if self.desk.state(lecture_id) == "ready" else None
        if draft is None or draft.created_at.isoformat() != form.get("createdAt"):
            raise LectureError("화면을 연 뒤에 초안이 바뀌었습니다. 새 내용을 확인한 뒤 다시 눌러 주세요.")
        old = load_context(lecture_id) if is_registered(lecture_id) else None
        new = apply_form(draft, form, old)
        if new.summary != draft.summary:
            new = new.model_copy(update={"fits": self.desk.fits(new.lecture_id, new.summary)})
        self.desk.save_draft(new)
        return new

    def pdf(self, lecture_id: str, which: str) -> Path:
        """이전(old) 또는 새(new) 강의 자료 파일"""
        # 등록되지 않은 강의는 여기서 오류로 처리한다.
        new = self.desk.new_pdf(lecture_id)
        return new if which == "new" else registered.deck_path(lecture_id)
