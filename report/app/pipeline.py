"""설문 응답에 맞는 리포트를 만들거나 저장된 리포트를 재사용한다."""

import time
from collections.abc import Callable, Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timedelta

from app.lecture.context import load_context, load_text
from app.persona import infer_tasks
from app.providers.llm import LLM, LLMError, LLMStop
from app.providers.pages import PageReader
from app.providers.search import SearchError, SearchKeyError, SearchProvider
from app.report.spec import make_spec
from app.report.verify import verify
from app.report.write import SCHEMAS, Writer
from app.research.brief import make_brief
from app.research.evaluate import (
    CHECK_DAYS,
    REQUIRED,
    SCOPES,
    empty_slots,
    evidence_for,
    has_news,
    is_expired,
    is_old_format,
    missing_slots,
    number_setting,
    one_source,
    shortage,
)
from app.research.loop import research
from app.schemas import (
    Draft,
    Evidence,
    Issue,
    LectureContext,
    Persona,
    ReportContent,
    ResearchBrief,
    Slot,
    StoredReport,
    StrictModel,
)
from app.store import SavedResearch, Store, now

MAX_REWRITES = 2
# 근거가 부족한 조사의 최대 시도 횟수. 이후에는 새로 쌓인 직무 자료만 확인한다.
MAX_TRIES = 3
# 같은 조사의 완료를 기다리는 최대 시간(초)
RESEARCH_WAIT = 1800
WAIT_STEP = 1
TOO_LONG = "분량이 정해진 쪽을 넘는다. 뜻은 그대로 두고 모든 문장을 지금의 3분의 2 길이로 줄인다."


class ReportError(RuntimeError):
    """리포트를 만들 수 없는 경우의 오류"""


class NotEnoughEvidence(ReportError):
    """검색 범위를 모두 넓혀도 근거가 없는 칸이 있는 경우의 오류"""


@dataclass
class Tools:
    store: Store
    # 조사와 기획에 사용하는 모델
    llm: LLM
    writer: LLM
    verifier: LLM
    search: SearchProvider
    reader: PageReader
    # 정해진 쪽을 넘친 칸을 찾는다.
    overflowing: Callable[[StoredReport], list[Slot]]
    # 새 리포트를 모두 사람이 확인한 뒤 배포할지 여부
    review_all: bool = False
    log: Callable[[str], None] = print
    # 단계별 소요 시간(초)
    times: dict[str, float] = field(default_factory=dict)

    def close(self) -> None:
        # search와 reader는 서비스 수명 동안 여러 리포트가 공유하므로 여기서는 리포트별 LLM 클라이언트와 Meter만 정리한다.
        closed_meters: set[int] = set()
        for client in (self.llm, self.writer, self.verifier):
            closer = getattr(client, "close", None)
            if callable(closer):
                closer()
            meter = getattr(client, "meter", None)
            if meter is not None and id(meter) not in closed_meters:
                closed_meters.add(id(meter))
                meter_closer = getattr(meter, "close", None)
                if callable(meter_closer):
                    meter_closer()

    @contextmanager
    def timed(self, stage: str) -> Iterator[None]:
        start = time.monotonic()
        try:
            yield
        finally:
            self.times[stage] = self.times.get(stage, 0) + time.monotonic() - start


def is_current(report: StoredReport, context: LectureContext) -> bool:
    """리포트에 사용한 강의 항목이 이후에 바뀌지 않았는지 확인한다."""
    revisions = {i: item.revision for i, item in context.items().items()}
    return all(revisions.get(i) == revision for i, revision in report.items.items())


def find_report(
    persona: Persona, store: Store, context: LectureContext
) -> StoredReport | None:
    """이후에 바뀐 강의 항목을 사용한 리포트는 제외한다."""
    report = store.load_report(persona.group_id)
    return report if report and is_current(report, context) else None


def is_stale(saved: SavedResearch) -> bool:
    """새 자료를 다시 확인할 시점인지 판단한다."""
    return now() - saved.checked_at > timedelta(
        days=min(number_setting("CHECK_DAYS", CHECK_DAYS), 36500)
    )


def research_key(persona: Persona) -> str:
    return "|".join((persona.lecture_id, persona.industry, persona.job))


def is_settled(report: StoredReport, store: Store) -> bool:
    """추가 검색이나 재작성 없이 배포할 수 있는지 판단한다. 기준은 작성일이 아니라 조사를 확인한 날이다."""
    key = research_key(report.persona)
    saved = store.load_research(key)
    if saved is None or is_stale(saved):
        return False
    return not is_outdated(report, saved.brief, store.load_evidence(key))


def is_outdated(
    report: StoredReport, brief: ResearchBrief, bank: list[Evidence]
) -> bool:
    return (
        is_old_format(report.evidence)
        or is_expired(report.basis, brief, bank)
        or has_news(report.basis, brief, bank)
    )


@contextmanager
def only_one(key: str, tools: Tools) -> Iterator[None]:
    """동일한 조사가 진행 중이면 완료될 때까지 기다린다."""
    waited = 0
    while not tools.store.claim(key):
        if waited == 0:
            tools.log("  산업과 직무가 같은 조사가 진행 중이라 끝나기를 기다립니다.")
        if waited >= RESEARCH_WAIT:
            raise ReportError(
                "같은 산업과 직무의 조사가 끝나지 않았습니다. 잠시 뒤 다시 실행하세요."
            )
        with tools.timed("같은 조사 기다림"):
            time.sleep(WAIT_STEP)
        waited += WAIT_STEP
        # 실행을 중단했거나 비용 상한에 도달하면 더 기다리지 않는다.
        tools.llm.meter.check()
    with tools.store.working(key):
        yield


def get_research(
    persona: Persona, context: LectureContext, tools: Tools
) -> tuple[ResearchBrief, list[Evidence]]:
    """요구사항과 근거를 반환한다. 산업과 직무가 같은 조사는 재사용하고, 확인한 지 오래되면 새 자료를 추가한다."""
    key = research_key(persona)
    store = tools.store
    with only_one(key, tools):
        saved = store.load_research(key)
        if saved:
            used = {
                saved.brief.practice_id,
                *(i for s in saved.brief.steps for i in s.concept_ids),
            }
            if not used <= context.items().keys() or is_old_format(store.load_evidence(key)):
                saved = None
        if saved is None:
            with tools.timed("업무 정리"):
                store.start_research(
                    make_brief(infer_tasks(persona, tools.llm), context, tools.llm)
                )
            saved = store.load_research(key)
        brief = saved.brief
        tools.log(
            f"  업무: {brief.theme} ({' → '.join(s.name for s in brief.steps)}), 실습 {brief.practice_id}"
        )

        def search(**options) -> tuple[ResearchBrief, list[Slot]]:
            with tools.timed("조사"):
                return research(
                    brief,
                    store,
                    tools.llm,
                    tools.search,
                    tools.reader,
                    tools.log,
                    **options,
                )

        missing = missing_slots(brief, store.load_evidence(key))
        if missing:
            if is_stale(saved):
                store.allow_search(key)
            may_search = is_stale(saved) or saved.tries < MAX_TRIES
            tried = saved.tries > 0 and not is_stale(saved)
            if not may_search:
                tools.log(
                    f"  이미 {saved.tries}번 조사해, 그 뒤에 쌓인 직무 자료만 살펴봅니다."
                )
            brief, missing = search(may_search=may_search, tried=tried)
        elif is_stale(saved):
            tools.log(
                f"  {saved.checked_at:%Y.%m.%d}에 확인한 조사에 새로 나온 자료를 더합니다."
            )
            try:
                brief, missing = search(checked=saved.checked_at)
            except (LLMStop, SearchKeyError):
                raise
            except (LLMError, SearchError) as e:
                tools.log(
                    f"  새 자료를 다 찾지 못했습니다. 다음 요청 때 다시 찾습니다. {e}"
                )
        else:
            tools.log("  산업과 직무가 같은 조사가 있어 근거를 다시 씁니다.")
        bank = store.load_evidence(key)
    if empty_slots(brief, bank):
        raise NotEnoughEvidence(shortage(brief, bank, missing))
    if missing:
        tools.log(
            "  다시 찾아도 출처가 1곳뿐인 칸이 있어, 표시를 붙여 만들고 승인을 기다립니다."
        )
    return brief, bank


def write_and_verify(
    writer: Writer,
    tools: Tools,
    keep: Callable[[ReportContent, list[Issue], list[Slot]], None],
    content: ReportContent | None = None,
    issues: list[Issue] | None = None,
    unchecked: list[Slot] | None = None,
) -> tuple[ReportContent, list[Issue]]:
    """리포트를 작성하고 검증하며, 문제가 발견된 칸만 다시 작성한다.

    각 칸은 앞 칸의 내용을 이어받으므로 순서대로 작성하고, 검증은 다음 칸을 작성하는 동안 병렬로 처리한다.
    다시 작성한 칸의 문제가 더 많으면 이전 글을 유지한다.
    작성과 검증을 마칠 때마다 keep으로 저장하여 중단되더라도 이어서 진행할 수 있다.
    """
    done: dict[Slot, StrictModel] = (
        {s: getattr(content, s) for s in SCHEMAS} if content else {}
    )
    issues, unchecked = list(issues or []), list(unchecked or [])
    todo: list[Slot] = [
        s for s in SCHEMAS if s not in done or any(i.slot == s for i in issues)
    ]
    # 칸별로 문제가 가장 적었던 글
    best: dict[Slot, tuple[StrictModel, list[Issue]]] = {}
    for slot in done:
        found = [i for i in issues if i.slot == slot]
        # 분량을 초과한 글로는 되돌리지 않는다.
        if slot not in unchecked and all(i.problem != TOO_LONG for i in found):
            best[slot] = (done[slot], found)
    for attempt in range(MAX_REWRITES + 1):
        with ThreadPoolExecutor(max_workers=len(SCHEMAS)) as pool:

            def check(slot: Slot) -> Future[list[Issue]]:
                return pool.submit(verify, slot, done[slot], writer, tools.verifier)

            checks = {s: check(s) for s in unchecked if s not in todo}
            for slot in todo:
                done[slot] = writer.write(
                    slot, done, [i.problem for i in issues if i.slot == slot]
                )
                checks[slot] = check(slot)
            unchecked = [s for s in SCHEMAS if s in checks]
            issues = [i for i in issues if i.slot not in unchecked]
            content = ReportContent.model_validate(
                {k: v.model_dump() for k, v in done.items()}
            )
            keep(content, issues, unchecked)
        worse = []
        for slot in unchecked:
            found = checks[slot].result()
            if slot in best and len(found) > len(best[slot][1]):
                worse.append(slot)
            else:
                best[slot] = (done[slot], found)
            done[slot], found = best[slot]
            issues += found
        content = ReportContent.model_validate(
            {k: v.model_dump() for k, v in done.items()}
        )
        tools.log(
            f"  작성 {attempt + 1}회: {', '.join(todo) or '이어서 검증'} → 고칠 점 {len(issues)}개"
        )
        if worse:
            tools.log(
                f"    다시 쓴 글에 고칠 점이 더 많아 앞의 글을 씁니다: {', '.join(worse)}"
            )
        unchecked = []
        keep(content, issues, unchecked)
        todo = [slot for slot in SCHEMAS if any(i.slot == slot for i in issues)]
        if not todo:
            break
    return content, issues


def read_items(brief: ResearchBrief, content: ReportContent) -> set[str]:
    """작성에 사용한 강의 항목. 하나라도 바뀌면 리포트를 새로 만든다."""
    return {
        brief.practice_id,
        content.method.tip_concept_id,
        *(i for s in brief.steps for i in s.concept_ids),
    }


def create_report(
    persona: Persona,
    context: LectureContext,
    tools: Tools,
    brief: ResearchBrief,
    bank: list[Evidence],
    spent: float,
) -> StoredReport:
    """spent는 이 리포트의 조사를 시작하기 전까지 사용한 비용이다."""
    draft = tools.store.load_draft(persona.group_id)
    if draft and (
        not is_current(draft.report, context) or is_outdated(draft.report, brief, bank)
    ):
        draft = None
    if draft and [o.slot for o in draft.report.one_source] != [
        o.slot for o in one_source(brief, bank)
    ]:
        # 중단된 이후 다른 출처를 찾았으면 새 근거로 처음부터 작성한다.
        draft = None
    before = draft.report.cost_usd if draft else 0.0

    def make(content: ReportContent, issues: list[Issue]) -> StoredReport:
        report = build(persona, brief, bank, context, content, issues)
        return report.model_copy(
            update={"cost_usd": before + tools.llm.cost_usd - spent}
        )

    def keep(
        content: ReportContent, issues: list[Issue], unchecked: list[Slot]
    ) -> None:
        tools.store.save_draft(
            brief.key, Draft(report=make(content, issues), unchecked=unchecked)
        )

    spec = make_spec(persona, brief, bank)
    writer = Writer(
        persona, brief, spec, bank, context, load_text(persona.lecture_id), tools.writer
    )

    def write(*args) -> tuple[ReportContent, list[Issue]]:
        with tools.timed("작성·검증"):
            return write_and_verify(writer, tools, *args)

    def too_long(content: ReportContent, issues: list[Issue]) -> list[Slot]:
        with tools.timed("PDF"):
            return tools.overflowing(make(content, issues))

    if draft:
        tools.log("  지난번에 쓰다가 멈춘 글이 있어 이어서 합니다.")
        content, issues = draft.report.content, draft.report.issues
        if draft.unchecked or issues:
            content, issues = write(keep, content, issues, draft.unchecked)
    else:
        content, issues = write(keep)

    if long := too_long(content, issues):
        tools.log(f"  정해진 쪽을 넘어 줄여 씁니다: {', '.join(long)}")
        others = [i for i in issues if i.slot not in long]
        content, issues = write(
            lambda content, issues, unchecked: keep(
                content, others + issues, unchecked
            ),
            content,
            [Issue(slot=s, problem=TOO_LONG) for s in long],
        )
        issues = others + issues
        if still := too_long(content, issues):
            issues += [
                Issue(slot=s, problem="줄여 쓴 뒤에도 분량이 정해진 쪽을 넘는다.")
                for s in still
            ]
    return make(content, issues)


def build(
    persona: Persona,
    brief: ResearchBrief,
    bank: list[Evidence],
    context: LectureContext,
    content: ReportContent,
    issues: list[Issue],
) -> StoredReport:
    items = context.items()
    method = evidence_for("method", brief, bank)
    cited = {c.evidence_id for c in content.scenario.cases}
    return StoredReport(
        group_id=persona.group_id,
        persona=persona.model_copy(update={"inferred_tasks": brief.inferred_tasks}),
        created_at=now(),
        items={i: items[i].revision for i in sorted(read_items(brief, content))},
        step_names=[s.name for s in brief.steps],
        practice_id=brief.practice_id,
        content=content,
        evidence=[e for e in bank if e.evidence_id in cited],
        basis=list(
            dict.fromkeys(
                e.key for slot in REQUIRED for e in evidence_for(slot, brief, bank)
            )
        ),
        issues=issues,
        one_source=one_source(brief, bank),
        method_scope=max((e.scope for e in method), key=SCOPES.index, default="same"),
    )


def get_report(persona: Persona, tools: Tools) -> tuple[StoredReport, bool]:
    """리포트와 재사용 여부를 반환한다. held 상태의 리포트는 승인 전에 배포하지 않는다.

    조사를 확인한 지 오래되면 새 자료를 찾고, 리포트에 사용할 자료가 있을 때만 다시 작성한다.
    """
    context, store = load_context(persona.lecture_id), tools.store

    def stored() -> StoredReport | None:
        return find_report(persona, store, context)

    if not persona.answered:
        raise ReportError(
            "산업과 직무를 모두 답하지 않아 리포트를 만들지 않습니다. 강의 요약본을 줍니다."
        )
    if (report := stored()) and is_settled(report, store):
        return report, True
    if not store.claim(persona.group_id):
        raise ReportError(
            "같은 그룹의 리포트를 만드는 중입니다. 잠시 뒤 다시 실행하면 완성된 리포트를 씁니다."
        )
    with store.working(persona.group_id):
        # 확인하는 동안 다른 작업에서 완성했을 수 있으므로 다시 조회한다.
        if (old := stored()) and is_settled(old, store):
            return old, True
        spent = tools.llm.cost_usd
        try:
            brief, bank = get_research(persona, context, tools)
            if old and not is_outdated(old, brief, bank):
                tools.log("  리포트에 더할 새 자료가 없습니다.")
                return old, True
            if old:
                tools.log(
                    "  새 자료가 있거나 기간이 지난 자료가 있어 리포트를 다시 씁니다."
                )
            report = create_report(persona, context, tools, brief, bank, spent)
        except NotEnoughEvidence as e:
            store.block(persona.group_id, str(e))
            raise
        except Exception as e:  # noqa: BLE001
            # 갱신에 실패해도 유효한 기존 리포트가 있으면 유지한다.
            if old is None or not is_usable(old, store):
                raise
            tools.log(
                f"  리포트를 갱신하지 못해 저장된 것을 씁니다. 다음 요청 때 다시 합니다. {e}"
            )
            return old, True
        report = report.model_copy(update={"must_review": tools.review_all})
        store.save_report(report)
    return report, False


def is_usable(report: StoredReport, store: Store) -> bool:
    """기간이 지난 근거를 사용하지 않은 리포트인지 확인한다."""
    key = research_key(report.persona)
    saved = store.load_research(key)
    return bool(saved) and not is_expired(
        report.basis, saved.brief, store.load_evidence(key)
    )


def approve(
    persona: Persona, store: Store, seen: datetime | None = None
) -> StoredReport:
    """승인 대기 중인 리포트를 배포할 수 있도록 한다. seen은 담당자가 읽은 리포트의 작성 시각이다."""
    report = find_report(persona, store, load_context(persona.lecture_id))
    if report is None:
        raise ReportError("승인할 리포트가 없습니다. 먼저 리포트를 만드세요.")
    if seen and report.created_at != seen:
        raise ReportError(
            "읽는 사이에 리포트가 새로 쓰였습니다. 새 내용을 확인한 뒤 승인하세요."
        )
    if report.held:
        report = report.model_copy(update={"approved_at": now()})
        store.save_report(report)
    return report
