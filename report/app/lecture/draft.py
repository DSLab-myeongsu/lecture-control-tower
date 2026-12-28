"""새 강의 자료로 강의 맥락과 요약의 초안을 만든다.

이미 등록한 강의는 바뀐 쪽이 포함된 항목만 모델로 수정하고, 쪽 번호만 바뀐 항목은 번호만 수정한다.
"""

import json
import os
import re
import threading
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
from typing import TypeVar

from pydantic import BaseModel, Field

from app import prompts
from app.lecture.context import MAX_TEXT, page_label
from app.lecture.deck import Deck, pages_in, pictures, spans
from app.providers.llm import LLM, AnswerRefused
from app.questions import title
from app.report.write import WRONG_TONE
from app.schemas import (
    ConceptCard,
    DeckDiff,
    ExcludedPages,
    ItemChange,
    LectureContext,
    LectureDraft,
    LectureId,
    LectureSummary,
    PageRange,
    PracticeCard,
    StrictModel,
    SummaryRow,
    SummaryWord,
    text,
)
from app.store import now

Card = ConceptCard | PracticeCard

# 한 번에 모델에 전달하는 최대 쪽수
MAX_PAGES = 60
# 항목 하나를 수정할 때 전달하는 그림의 최대 수
MAX_IMAGES = 20
IMAGE_WIDTH = 800
# 모델에 동시에 요청하는 수
WORKERS = 4
# 새 쪽의 위치를 정할 때 앞뒤로 보여 주는 항목 수
NEIGHBORS = 3
UNPLACED = "AI가 어느 항목에 넣을지 정하지 못한 쪽"

T = TypeVar("T", bound=BaseModel)
A = TypeVar("A")
B = TypeVar("B")


class Stopped(RuntimeError):
    """담당자가 중단했거나 함께 진행하던 작업이 실패한 경우의 오류"""


# 모델의 응답 형식


class Span(StrictModel):
    first: int
    last: int


class Period(StrictModel):
    period: int = Field(ge=1)
    name: str
    first: int
    last: int


class Outline(StrictModel):
    periods: list[Period] = Field(min_length=1, max_length=12)


class ConceptDraft(StrictModel):
    period: int
    title: text(30, "개념의 이름")
    summary: text(120, "무엇을 배우는지")
    pages: list[Span] = Field(min_length=1)
    unconfirmed: list[str]


class StepDraft(StrictModel):
    step: text(45, "강의에서 한 일. '~한다'로 끝낸다")
    first: int
    last: int


class PracticeBody(StrictModel):
    title: text(35, "실습의 이름. 결과물이 드러나게")
    skill: text(40, "유지할 기술")
    steps: list[StepDraft] = Field(min_length=2, max_length=10)
    tools: list[str] = Field(min_length=1)
    swappable: list[str] = Field(min_length=1)
    prerequisites: list[str]
    unconfirmed: list[str]


class PracticeDraft(PracticeBody):
    period: int
    pages: list[Span] = Field(min_length=1)


class ExcludedDraft(StrictModel):
    pages: list[Span] = Field(min_length=1)
    reason: str


class Join(StrictModel):
    item_id: str
    pages: list[Span] = Field(min_length=1)


class Cards(StrictModel):
    concepts: list[ConceptDraft]
    practices: list[PracticeDraft]
    excluded: list[ExcludedDraft]
    joins: list[Join]


class ConceptEdit(StrictModel):
    title: text(30, "개념의 이름")
    summary: text(120, "무엇을 배우는지")
    unconfirmed: list[str]
    meaning_changed: bool
    reason: text(80, "무엇이 달라졌는지")


class PracticeEdit(PracticeBody):
    meaning_changed: bool
    reason: text(80, "무엇이 달라졌는지")


class RowDraft(StrictModel):
    name: text(8, "교시의 짧은 이름")
    headline: text(32, "핵심 문장")
    body: text(110, "배운 내용 2~3문장")
    flow: list[text(10, "단계 이름")] = Field(max_length=4)
    points: list[text(36, "꼭 기억할 점")] = Field(min_length=2, max_length=2)
    pages: list[Span] = Field(min_length=1, max_length=3)
    reason: str


class WordDraft(StrictModel):
    word: text(12, "용어")
    meaning: text(28, "쉬운 뜻")


class WordsDraft(StrictModel):
    words: list[WordDraft] = Field(min_length=6, max_length=8)


class SavedAnswers:
    """받은 응답을 폴더에 저장하여, 중단 후 다시 시작해도 비용이 중복되지 않도록 한다."""

    def __init__(self, llm: LLM, folder: Path, stop: threading.Event):
        self._llm, self._folder, self._stop = llm, folder, stop

    @property
    def cost_usd(self) -> float:
        return self._llm.cost_usd

    def check(self) -> None:
        if self._stop.is_set():
            raise Stopped("멈췄습니다.")

    def ask(
        self,
        system: str,
        user: str,
        schema: type[T],
        check: Callable[[T], None] | None = None,
        images: dict[str, bytes] | None = None,
    ) -> T:
        self.check()
        key = sha256("\0".join((self._llm.model, system, user, json.dumps(schema.model_json_schema(), sort_keys=True, ensure_ascii=False))).encode())
        for image in (images or {}).values():
            key.update(image)
        saved = self._folder / f"{key.hexdigest()}.json"
        if saved.exists():
            try:
                return schema.model_validate_json(saved.read_bytes())
            except Exception:  # noqa: BLE001
                saved.unlink(missing_ok=True)
        answer = self._llm.ask(system, user, schema, check, images=images)
        self._folder.mkdir(parents=True, exist_ok=True)
        temp = self._folder / f".{saved.name}.{threading.get_ident()}.tmp"
        temp.write_text(answer.model_dump_json(), encoding="utf-8")
        os.replace(temp, saved)
        return answer


def each(work: Callable[[A], B], things: Iterable[A], stop: threading.Event) -> list[B]:
    """제한된 수만큼 병렬 처리한다. 하나가 실패하면 시작하지 않은 작업은 실행하지 않는다."""
    if not (things := list(things)):
        return []

    def run(thing: A) -> B:
        if failed.is_set() or stop.is_set():
            raise Stopped("멈췄습니다.")
        try:
            return work(thing)
        except Exception:
            failed.set()
            raise

    failed = threading.Event()
    with ThreadPoolExecutor(WORKERS) as pool:
        futures = [pool.submit(run, thing) for thing in things]
    errors = [e for f in futures if (e := f.exception())]
    if errors:
        raise next((e for e in errors if not isinstance(e, Stopped)), errors[0])
    return [f.result() for f in futures]


def ranges(found: Iterable[Span]) -> list[int]:
    return pages_in((s.first, s.last) for s in found if s.first <= s.last)


def listing(card: Card) -> str:
    lines = [f"{item_id(card)} ({card.period}교시, {page_label(card.pages)}) {card.title}"]
    if isinstance(card, ConceptCard):
        lines.append(card.summary)
    else:
        lines.append(f"배우는 기술: {card.skill}")
        lines += [
            f"{n}단계 ({page_label([pages])}): {step}"
            for n, (step, pages) in enumerate(zip(card.steps, card.step_pages, strict=True), 1)
        ]
        lines.append(f"도구: {', '.join(card.tools)}")
        lines.append(f"바꿀 수 있는 것: {', '.join(card.swappable)}")
        lines.append(f"미리 필요한 경험: {', '.join(card.prerequisites) or '없음'}")
    if card.unconfirmed:
        lines.append(f"확인 필요: {' / '.join(card.unconfirmed)}")
    return "\n".join(lines)


def item_id(card: Card) -> str:
    return card.concept_id if isinstance(card, ConceptCard) else card.practice_id


def slides(texts: dict[int, str], pages: Iterable[int]) -> str:
    return "\n\n".join(f"[{p}쪽]\n{texts.get(p) or '(뽑은 글자 없음)'}" for p in pages)


def renumber(sentence: str, to_new: dict[int, int]) -> str:
    """글에 적힌 쪽 번호를 새 번호로 바꾼다. (예: '92쪽은 A4 1장', '150, 151쪽')"""
    return re.sub(
        r"\d+(?:\s*[,~]\s*\d+)*(?=쪽)",
        lambda m: re.sub(r"\d+", lambda n: str(to_new.get(int(n[0]), int(n[0]))), m[0]),
        sentence,
    )


def moved(card: Card, to_new: dict[int, int]) -> Card | None:
    """쪽 번호만 새 강의 자료에 맞춘다. 남은 쪽이 없으면 None을 반환한다."""
    pages = [to_new[p] for p in pages_in(card.pages) if p in to_new]
    if not pages:
        return None
    update = {"pages": spans(pages), "unconfirmed": [renumber(u, to_new) for u in card.unconfirmed]}
    if isinstance(card, PracticeCard):
        update["step_pages"] = [step_range(r, to_new, pages[0]) for r in card.step_pages]
    return card.model_copy(update=update)


def step_range(pages: PageRange, to_new: dict[int, int], default: int) -> PageRange:
    left = [to_new[p] for p in pages_in([pages]) if p in to_new] or [default]
    return min(left), max(left)


class Drafter:
    def __init__(
        self,
        lecture_id: LectureId,
        deck: Deck,
        llm: SavedAnswers,
        stop: threading.Event,
        log: Callable[[str], None],
        fits: Callable[[LectureId, LectureSummary], bool],
    ):
        self.lecture_id, self.deck, self.llm, self.stop = lecture_id, deck, llm, stop
        self.log, self.fits = log, fits
        self.warnings: list[str] = []

    def images(self, pages: Iterable[int]) -> dict[str, bytes]:
        return {f"{p}쪽 그림": image for p, image in pictures(self.deck.path, pages, IMAGE_WIDTH).items()}

    # 처음 등록하는 강의

    def outline(self) -> list[Period]:
        """교시별 첫 쪽과 끝 쪽. 사이에 빈 쪽은 앞 교시에 포함한다."""
        count = self.deck.page_count

        def check(answer: Outline) -> None:
            starts = [p.first for p in answer.periods]
            if [p.period for p in answer.periods] != list(range(1, len(starts) + 1)):
                raise ValueError("period는 1부터 차례로 적습니다.")
            if starts != sorted(set(starts)) or starts[0] < 1 or any(not p.first <= p.last <= count for p in answer.periods):
                raise ValueError(f"교시의 쪽은 1~{count} 안에서 앞에서부터 겹치지 않게 적습니다.")

        heads = "\n".join(f"{p}쪽: {' / '.join(t.splitlines()[:3])[:90]}" for p, t in self.deck.texts.items())
        front = "\n\n".join(slides(self.deck.texts, [p]) for p in list(self.deck.texts)[:8])
        periods = self.llm.ask(
            prompts.load("lecture_style", "lecture_outline"),
            f"강의 이름: {title(self.lecture_id)}\n\n[쪽별 첫머리]\n{heads}\n\n[앞쪽의 원문]\n{front}",
            Outline,
            check,
        ).periods
        ends = [p.first - 1 for p in periods[1:]] + [periods[-1].last]
        return [p.model_copy(update={"last": end}) for p, end in zip(periods, ends, strict=True)]

    def cards(self, pages: list[int], period: int | None, near: list[Card], note: str) -> Cards:
        """쪽을 개념, 실습, 제외할 쪽으로 정리한다. period를 지정하면 모두 해당 교시로 처리한다."""
        known = {item_id(c) for c in near}
        periods = {period} if period else {c.period for c in near} | {max((c.period for c in near), default=0) + 1}

        def placed(answer: Cards) -> list[int]:
            groups = (*answer.concepts, *answer.practices, *answer.excluded, *answer.joins)
            return [p for group in groups for p in ranges(group.pages)]

        def check(answer: Cards) -> None:
            problems, used = [], placed(answer)
            if missing := sorted(set(pages) - set(used)):
                problems.append(f"어디에도 넣지 않은 쪽: {missing}")
            if outside := sorted(set(used) - set(pages)):
                problems.append(f"주어지지 않은 쪽: {outside}")
            if unknown := sorted({j.item_id for j in answer.joins} - known):
                problems.append(f"없는 항목 번호: {unknown}")
            if not period and (wrong := {c.period for c in (*answer.concepts, *answer.practices)} - periods):
                problems.append(f"period는 {sorted(periods)} 중에서 고릅니다: {sorted(wrong)}")
            for practice in answer.practices:
                inside = set(ranges(practice.pages))
                if any(not {s.first, s.last} <= inside or s.first > s.last for s in practice.steps):
                    problems.append(f"'{practice.title}'의 단계는 그 실습의 쪽 안에 있어야 합니다.")
            if problems:
                raise ValueError("\n".join(problems))

        parts = [note]
        if near:
            parts.append("[이미 있는 항목]\n" + "\n\n".join(listing(c) for c in near))
        parts.append(f"[정리할 쪽: {page_label(spans(pages))}]\n{slides(self.deck.texts, pages)}")
        try:
            answer = self.llm.ask(
                prompts.load("lecture_style", "lecture_cards"), "\n\n".join(parts), Cards, check, self.images(pages)
            )
        except AnswerRefused as e:
            answer = self.repair(e.answer, pages, known, periods, period)
        return answer

    def repair(self, answer: Cards, pages: list[int], known: set[str], periods: set[int], period: int | None) -> Cards:
        """반복해서 요청해도 누락된 쪽은 담당자가 확인할 수 있도록 제외한 쪽에 모은다."""
        wanted = set(pages)

        def kept(group):
            left = sorted(wanted & set(ranges(group.pages)))
            return group.model_copy(update={"pages": [Span(first=a, last=b) for a, b in spans(left)]}) if left else None

        def fixed(practice: PracticeDraft) -> PracticeDraft:
            inside = ranges(practice.pages)
            steps = []
            for s in practice.steps:
                ok = {s.first, s.last} <= set(inside) and s.first <= s.last
                steps.append(s if ok else s.model_copy(update={"first": inside[0], "last": inside[0]}))
            return practice.model_copy(update={"steps": steps})

        def in_period(card):
            return card if period or card.period in periods else card.model_copy(update={"period": min(periods)})

        concepts = [in_period(c) for g in answer.concepts if (c := kept(g))]
        practices = [fixed(in_period(p)) for g in answer.practices if (p := kept(g))]
        excluded = [e for g in answer.excluded if (e := kept(g))]
        joins = [j for g in answer.joins if g.item_id in known and (j := kept(g))]
        used = {p for group in (*concepts, *practices, *excluded, *joins) for p in ranges(group.pages)}
        if missing := sorted(wanted - used):
            excluded.append(ExcludedDraft(pages=[Span(first=a, last=b) for a, b in spans(missing)], reason=UNPLACED))
            self.warnings.append(f"{page_label(spans(missing))}은 AI가 어느 항목에 넣을지 정하지 못해 제외했습니다.")
        return Cards(concepts=concepts, practices=practices, excluded=excluded, joins=joins)

    def register(self) -> tuple[LectureContext, list[ItemChange]]:
        periods = self.outline()
        self.log("교시를 나눴어요: " + ", ".join(f"{p.period}교시 {p.first}~{p.last}쪽" for p in periods))
        chunks = [
            (period, pages[start : start + size])
            for period in periods
            if (pages := list(range(period.first, period.last + 1)))
            for size in [-(-len(pages) // -(-len(pages) // MAX_PAGES))]
            for start in range(0, len(pages), size)
        ]

        def work(chunk: tuple[Period, list[int]]) -> Cards:
            period, pages = chunk
            answer = self.cards(pages, period.period, [], f"{period.period}교시 {period.name}")
            self.log(f"{period.period}교시 {page_label(spans(pages))}을 정리했습니다.")
            return answer

        numbers = Numbers([])
        concepts, practices, excluded = [], [], []
        for (period, _), answer in zip(chunks, each(work, chunks, self.stop), strict=True):
            new = numbers.make(answer, period.period)
            concepts += new[0]
            practices += new[1]
            excluded += new[2]
        edges = {"표지와 강의 안내": range(1, periods[0].first), "끝인사": range(periods[-1].last + 1, self.deck.page_count + 1)}
        excluded += [ExcludedPages(pages=spans(pages), reason=reason) for reason, pages in edges.items() if pages]
        context = LectureContext(
            lecture_id=self.lecture_id,
            title=title(self.lecture_id),
            page_count=self.deck.page_count,
            concepts=concepts,
            practices=practices,
            excluded=excluded,
        )
        if not practices:
            self.warnings.append("실습을 찾지 못했습니다. 실습이 하나도 없으면 응용 실습 과제를 쓸 수 없습니다.")
        return context, [ItemChange(item_id=i, kind="new", reason="") for i in context.items()]

    # 이미 등록한 강의

    def update(
        self, old: LectureContext, old_texts: dict[int, str], diff: DeckDiff
    ) -> tuple[LectureContext, list[ItemChange]]:
        """바뀐 쪽이 포함된 항목만 수정한다."""
        before = old.items()
        cards = {i: card for i, c in before.items() if (card := moved(c, diff.pairs))}
        changed, removed = set(diff.changed), set(diff.removed)
        open_items = {
            i for i in cards if changed & set(pages_in(cards[i].pages)) or removed & set(pages_in(before[i].pages))
        }
        excluded = [
            ExcludedPages(pages=spans(pages), reason=e.reason)
            for e in old.excluded
            if (pages := [n for p in pages_in(e.pages) if (n := diff.pairs.get(p)) and n not in changed])
        ]
        # 제외한 쪽이 바뀌면 학습 내용이 추가되었을 수 있으므로 새 쪽과 동일하게 정리한다.
        reasons = {
            n: e.reason for e in old.excluded for p in pages_in(e.pages) if (n := diff.pairs.get(p)) and n in changed
        }
        runs = spans([*diff.added, *reasons])
        blocks = [list(range(s, min(s + MAX_PAGES, b + 1))) for a, b in runs for s in range(a, b + 1, MAX_PAGES)]
        numbers = Numbers([*before, *old.retired])
        items: list[ItemChange] = []

        def place(pages: list[int]) -> Cards:
            note = "강의 자료에 새로 생긴 쪽입니다."
            for page in (p for p in pages if p in reasons):
                note += f"\n{page}쪽은 전에도 있던 쪽이고, '{reasons[page]}'(이)라 제외했습니다. 내용이 크게 달라지지 않았으면 계속 제외합니다."
            return self.cards(pages, None, self.near(cards, pages), note)

        answers = each(place, blocks, self.stop)
        joined: dict[str, set[int]] = {}
        for answer in answers:
            for join in answer.joins:
                joined.setdefault(join.item_id, set()).update(ranges(join.pages))
            new = numbers.make(answer, None)
            excluded += new[2]
            for card in (*new[0], *new[1]):
                cards[item_id(card)] = card
                items.append(ItemChange(item_id=item_id(card), kind="new", reason="새로 생긴 쪽의 내용입니다."))
        if blocks:
            self.log(f"새로 생긴 쪽을 정리했습니다. 새 항목 {len(items)}개")
        for i, pages in joined.items():
            cards[i] = cards[i].model_copy(update={"pages": spans([*pages_in(cards[i].pages), *pages])})
            open_items.add(i)

        to_old = {n: o for o, n in diff.pairs.items()}

        def work(i: str) -> tuple[Card, ItemChange]:
            result = self.redraft(before[i], cards[i], old_texts, changed | joined.get(i, set()), removed, to_old)
            self.log(f"{i} {result[0].title}: {'내용이 바뀌었습니다' if result[1].rewrite else '정리한 내용은 그대로입니다'}")
            return result

        for card, change in each(work, sorted(open_items), self.stop):
            cards[change.item_id] = card
            items.append(change)
        gone = [i for i in before if i not in cards]
        items += [ItemChange(item_id=i, kind="removed", reason="강의 자료에서 빠졌습니다.", rewrite=True) for i in gone]

        def ordered(kind: type[Card]) -> list:
            return sorted((c for c in cards.values() if isinstance(c, kind)), key=lambda c: c.pages[0])

        context = LectureContext(
            lecture_id=self.lecture_id,
            title=old.title,
            page_count=self.deck.page_count,
            concepts=ordered(ConceptCard),
            practices=ordered(PracticeCard),
            excluded=excluded,
            retired=sorted({*old.retired, *gone}),
        )
        return context, items

    def near(self, cards: dict[str, Card], pages: list[int]) -> list[Card]:
        """새 쪽의 바로 앞뒤에 있는 항목"""
        ordered = sorted(cards.values(), key=lambda c: c.pages[0])
        earlier = [c for c in ordered if c.pages[0][0] < pages[0]]
        later = [c for c in ordered if c.pages[0][0] > pages[-1]]
        return earlier[-NEIGHBORS:] + later[:NEIGHBORS]

    def redraft(
        self,
        old: Card,
        card: Card,
        old_texts: dict[int, str],
        changed: set[int],
        removed: set[int],
        to_old: dict[int, int],
    ) -> tuple[Card, ItemChange]:
        """이미 배정된 쪽만 사용하여 항목 하나를 새 강의 자료에 맞게 수정한다."""
        inside = pages_in(card.pages)
        touched = [p for p in inside if p in changed]
        gone = [p for p in pages_in(old.pages) if p in removed]
        earlier = [to_old[p] for p in touched if p in to_old] + gone
        parts = [
            f"[이전 정리. 쪽 번호는 새 강의 자료에 맞춰 둠]\n{listing(card)}",
            f"[새 강의 자료에서 바뀌거나 새로 들어온 쪽] {page_label(spans(touched)) if touched else '없음'}",
            f"[이전 강의 자료에서 바뀌거나 빠진 쪽의 원문. 쪽 번호는 이전 번호]\n{slides(old_texts, sorted(earlier))[:MAX_TEXT] or '없음'}",
            f"[새 강의 자료의 원문]\n{slides(self.deck.texts, inside)[:MAX_TEXT]}",
        ]
        schema = ConceptEdit if isinstance(card, ConceptCard) else PracticeEdit

        def check(answer: ConceptEdit | PracticeEdit) -> None:
            if isinstance(answer, PracticeEdit) and any(
                not {s.first, s.last} <= set(inside) or s.first > s.last for s in answer.steps
            ):
                raise ValueError(f"단계의 쪽은 {page_label(card.pages)} 안에 있어야 합니다.")

        answer = self.llm.ask(
            prompts.load("lecture_style", "lecture_item"),
            "\n\n".join(parts),
            schema,
            check,
            self.images(touched[:MAX_IMAGES]),
        )
        fields = answer.model_dump(exclude={"meaning_changed", "reason", "steps"})
        if isinstance(answer, PracticeEdit):
            fields |= {"steps": [s.step for s in answer.steps], "step_pages": [(s.first, s.last) for s in answer.steps]}
        new = card.model_copy(update=fields)
        same = not answer.meaning_changed and not must_rewrite(card, new)
        kind = "same" if same and body(new) == body(card) else "edited"
        return new, ItemChange(item_id=item_id(card), kind=kind, reason=answer.reason, rewrite=not same)

    # 요약

    def summarize(
        self,
        context: LectureContext,
        items: list[ItemChange],
        old_context: LectureContext | None = None,
        old: LectureSummary | None = None,
        diff: DeckDiff | None = None,
    ) -> tuple[LectureSummary, dict[int, str], bool]:
        """바뀐 교시만 다시 작성한다. 요약, 바뀐 교시와 이유, 용어의 변경 여부를 반환한다."""
        cards = context.items()
        by_period: dict[int, list[Card]] = {}
        for card in cards.values():
            by_period.setdefault(card.period, []).append(card)
        previous = {r.period: moved_row(r, diff.pairs) for r in old.rows} if old and diff else {}
        known = (old_context.items() if old_context else {}) | cards
        todo = {known[c.item_id].period for c in items if c.kind == "new" or c.rewrite}
        # 핵심 쪽이 모두 빠진 교시
        todo |= {p for p, row in previous.items() if not row.pages}
        todo = {p for p in todo if p in by_period} | (by_period.keys() - previous.keys())
        rows = {p: r for p, r in previous.items() if p in by_period}

        def work(period: int) -> tuple[int, RowDraft]:
            return period, self.row(by_period[period], rows.get(period), len(by_period), items)

        notes: dict[int, str] = {}
        for period, answer in each(work, sorted(todo), self.stop):
            new = to_row(period, answer)
            if new != rows.get(period):
                notes[period] = answer.reason if period in rows else ""
            rows[period] = new
        dropped = sorted(previous.keys() - rows.keys())
        if dropped:
            self.warnings.append(f"{', '.join(map(str, dropped))}교시의 내용이 강의 자료에서 모두 빠져 요약에서도 뺐습니다.")
        ordered = [rows[p] for p in sorted(rows)]
        old_words = old.words if old else []
        words = self.words(ordered, old_words) if notes or not old_words else old_words
        summary = LectureSummary(rows=ordered, words=words)
        return self.shorten(summary, by_period, notes, items), notes, words != old_words

    def row(
        self, cards: list[Card], old: SummaryRow | None, count: int, items: list[ItemChange], shorter: bool = False
    ) -> RowDraft:
        inside = {p for c in cards for p in pages_in(c.pages)}
        reasons = [f"- {c.item_id}: {c.reason}" for c in items if c.reason and c.item_id in {item_id(x) for x in cards}]
        parts = [
            f"{cards[0].period}교시. 이 강의는 모두 {count}교시입니다.",
            "[이 교시의 항목]\n" + "\n\n".join(listing(c) for c in cards),
        ]
        if old:
            parts.append(f"[이전 요약]\n{old.model_dump_json(exclude={'period'})}")
        if old and reasons:
            parts.append("[강의 자료에서 바뀐 점]\n" + "\n".join(reasons))
        if shorter:
            parts.append("[고칠 점]\n표가 한 쪽을 넘습니다. 뜻은 그대로 두고 body와 points를 지금의 3분의 2 길이로 줄이세요.")
        parts.append(f"[강의 자료의 원문]\n{slides(self.deck.texts, sorted(inside))[:MAX_TEXT]}")

        def check(answer: RowDraft) -> None:
            problems = [
                f"'-습니다'로 끝나는 문장이 아닙니다: {s}"
                for s in (answer.headline, answer.body, *answer.points)
                if WRONG_TONE.search(s)
            ]
            if outside := sorted(set(ranges(answer.pages)) - inside):
                problems.append(f"이 교시의 항목에 없는 쪽: {outside}")
            if not ranges(answer.pages):
                problems.append("pages에 쪽 번호를 적습니다.")
            if problems:
                raise ValueError("\n".join(problems))

        return self.llm.ask(prompts.load("lecture_style", "lecture_row"), "\n\n".join(parts), RowDraft, check)

    def words(self, rows: list[SummaryRow], old: list[SummaryWord]) -> list[SummaryWord]:
        known = "\n".join(f"{w.word}: {w.meaning}" for w in old)
        lines = "\n".join(f"{r.period}교시 {r.name}: {r.headline} {r.body} {' '.join(r.points)}" for r in rows)
        answer = self.llm.ask(
            prompts.load("lecture_style", "lecture_words"),
            f"[강의 요약]\n{lines}\n\n[이전 용어]\n{known or '없음'}",
            WordsDraft,
        )
        return [SummaryWord(word=w.word, meaning=w.meaning) for w in answer.words]

    def shorten(
        self, summary: LectureSummary, by_period: dict[int, list[Card]], notes: dict[int, str], items: list[ItemChange]
    ) -> LectureSummary:
        """요약이 한 쪽을 넘으면 이번에 작성한 교시만 한 번 줄인다. 그래도 넘으면 줄이기 전의 글을 사용한다."""
        if not notes or self.fits(self.lecture_id, summary):
            return summary
        self.log("요약이 한 쪽을 넘어 줄여 쓰고 있습니다.")
        rows = {r.period: r for r in summary.rows}

        def work(period: int) -> SummaryRow:
            return to_row(period, self.row(by_period[period], rows[period], len(rows), items, shorter=True))

        rows |= {r.period: r for r in each(work, sorted(notes), self.stop)}
        shorter = LectureSummary(rows=[rows[p] for p in sorted(rows)], words=summary.words)
        if self.fits(self.lecture_id, shorter):
            return shorter
        self.log("내용이 많아 요약을 한 쪽 넘게 두었습니다. 그대로 승인할 수 있습니다.")
        return summary


class Numbers:
    """새 항목의 번호를 발급한다. 삭제한 항목의 번호는 재사용하지 않는다."""

    def __init__(self, used: Iterable[str]):
        used = list(used)
        self.last = {kind: max((int(i[1:]) for i in used if i[0] == kind), default=0) for kind in "CP"}

    def next(self, kind: str) -> str:
        self.last[kind] += 1
        return f"{kind}{self.last[kind]:02d}"

    def make(self, answer: Cards, period: int | None):
        concepts = [
            ConceptCard(
                concept_id=self.next("C"),
                revision=1,
                period=period or c.period,
                title=c.title,
                pages=spans(ranges(c.pages)),
                unconfirmed=c.unconfirmed,
                summary=c.summary,
            )
            for c in answer.concepts
        ]
        practices = [
            PracticeCard(
                practice_id=self.next("P"),
                revision=1,
                period=period or p.period,
                pages=spans(ranges(p.pages)),
                steps=[s.step for s in p.steps],
                step_pages=[(s.first, s.last) for s in p.steps],
                **p.model_dump(include={"title", "skill", "tools", "swappable", "prerequisites", "unconfirmed"}),
            )
            for p in answer.practices
        ]
        excluded = [ExcludedPages(pages=spans(ranges(e.pages)), reason=e.reason) for e in answer.excluded]
        return concepts, practices, excluded


def body(card: Card) -> dict:
    """쪽 번호와 revision을 제외한 내용"""
    return card.model_dump(exclude={"revision", "pages", "step_pages"})


def must_rewrite(old: Card, new: Card) -> bool:
    """리포트에 실습의 단계 번호가 포함되므로 단계가 달라지면 다시 작성해야 한다."""
    return isinstance(old, PracticeCard) and isinstance(new, PracticeCard) and old.steps != new.steps


def to_row(period: int, answer: RowDraft) -> SummaryRow:
    return SummaryRow(
        period=period, pages=spans(ranges(answer.pages)), **answer.model_dump(exclude={"pages", "reason"})
    )


def moved_row(row: SummaryRow, to_new: dict[int, int]) -> SummaryRow:
    return row.model_copy(update={"pages": spans(to_new[p] for p in pages_in(row.pages) if p in to_new)})


def with_revisions(context: LectureContext, old: LectureContext | None, items: list[ItemChange]) -> LectureContext:
    """리포트를 다시 만들 항목만 revision을 올린다. 쪽 번호만 바뀐 항목은 기존 리포트를 유지한다."""
    before = old.items() if old else {}
    rewrite = {c.item_id for c in items if c.rewrite}

    def revised(card: Card) -> Card:
        i = item_id(card)
        return card.model_copy(update={"revision": before[i].revision + (i in rewrite) if i in before else 1})

    return context.model_copy(
        update={
            "concepts": [revised(c) for c in context.concepts],
            "practices": [revised(p) for p in context.practices],
            "reviewed": True,
        }
    )


def fingerprint(context: LectureContext | None) -> str:
    return sha256(context.model_dump_json().encode()).hexdigest() if context else ""


def make_draft(
    lecture_id: LectureId,
    file_name: str,
    deck: Deck,
    llm: SavedAnswers,
    stop: threading.Event,
    log: Callable[[str], None],
    fits: Callable[[LectureId, LectureSummary], bool],
    old: tuple[LectureContext, LectureSummary, dict[int, str], DeckDiff] | None = None,
) -> LectureDraft:
    """old는 등록된 강의 맥락, 요약, 원문과 비교 결과이며 처음 등록하는 강의에는 없다."""
    drafter = Drafter(lecture_id, deck, llm, stop, log, fits)
    context_before, summary_before, texts, diff = old or (None, None, {}, None)
    if context_before and diff:
        context, items = drafter.update(context_before, texts, diff)
    else:
        context, items = drafter.register()
    log("요약을 확인하고 있습니다.")
    summary, rows, words_changed = drafter.summarize(context, items, context_before, summary_before, diff)
    return LectureDraft(
        lecture_id=lecture_id,
        file_name=file_name,
        created_at=now(),
        base=fingerprint(context_before),
        diff=diff,
        context=context,
        items=items,
        summary=summary,
        rows=rows,
        words_changed=words_changed,
        fits=fits(lecture_id, summary),
        warnings=drafter.warnings,
        cost_usd=llm.cost_usd,
    )
