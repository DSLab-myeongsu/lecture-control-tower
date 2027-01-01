"""근거를 검색하여 저장하고, 부족하면 범위를 넓혀 다시 검색한다."""

from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from typing import Literal

from pydantic import Field

from app import prompts
from app.providers.llm import LLM, LLMError, LLMStop
from app.providers.pages import PageReader
from app.providers.search import Hit, SearchError, SearchKeyError, SearchProvider
from app.questions import industries
from app.research.evaluate import (
    COMMON,
    MAX_SOURCE_YEARS,
    REQUIRED,
    date_is_real,
    empty_slots,
    is_copy,
    is_recent,
    mentions_ai,
    missing_slots,
    number_setting,
    origin_of,
    quote_is_real,
    reliability,
    scope_of,
    site,
    used_sites,
)
from app.schemas import (
    Evidence,
    ResearchBrief,
    ResearchQuestion,
    Scope,
    Slot,
    StrictModel,
    group_line,
)
from app.store import Store

# 범위별 검색 횟수. 앞 범위의 근거가 부족할 때만 다음 범위로 넓힌다.
STAGES: tuple[tuple[Scope, int], ...] = (("same", 2), ("similar", 1), ("common", 2))
# 산업만 답한 그룹은 비슷한 산업까지만 검색하고,
# 직무만 답한 그룹은 산업을 구분하지 않고 해당 직무의 자료를 검색한다.
ONLY_INDUSTRY: tuple[tuple[Scope, int], ...] = (("same", 3), ("similar", 1))
ONLY_JOB: tuple[tuple[Scope, int], ...] = (("same", 4),)
# 부족한 칸만 다른 출처에서 다시 검색하는 횟수
RETRIES = 2
STAGE_NAMES: dict[Scope, str] = {
    "same": "같은 산업, 같은 직무",
    "similar": "비슷한 산업, 같은 직무",
    "common": "산업과 상관없이 같은 직무",
}
ONLY_INDUSTRY_NAMES: dict[Scope, str] = {"same": "같은 산업", "similar": "비슷한 산업"}
ONLY_JOB_NAMES: dict[Scope, str] = {"same": "같은 직무"}
# 직무 자료에서 한 번에 확인하는 근거 수
MAX_BORROW = 30
QUERIES_PER_ROUND = 2
PAGES_PER_QUERY = 3
# 한 번에 선택한 페이지는 모두 병렬로 읽는다.
READERS = QUERIES_PER_ROUND * PAGES_PER_QUERY
# 페이지 하나에서 모델에 전달하는 최대 글자 수
MAX_PAGE = 12000
# 검색에 늦게 노출되는 자료를 고려하여 이전 확인일보다 앞당기는 기간(일)
OVERLAP = timedelta(days=7)
# 이보다 짧으면 본문을 읽지 못한 것으로 판단한다.
MIN_PAGE = 200


class Revision(StrictModel):
    question_id: str
    question: str


class QueryPlan(StrictModel):
    queries: list[str] = Field(min_length=1, max_length=QUERIES_PER_ROUND)
    revised: list[Revision]


class Selection(StrictModel):
    numbers: list[int] = Field(max_length=PAGES_PER_QUERY)


class Finding(StrictModel):
    question_ids: list[str] = Field(min_length=1)
    quote: str
    ai_use: str
    summary: str
    relevance: Literal[0, 1, 2]
    industry: str
    same_job: bool


class Extraction(StrictModel):
    publisher: str
    published: str
    kind: Literal["public", "academic", "company", "press", "other"]
    is_ad: bool
    findings: list[Finding] = Field(max_length=3)


class Match(StrictModel):
    number: int
    question_ids: list[str]


class Matching(StrictModel):
    matches: list[Match]


def stages(brief: ResearchBrief) -> tuple[tuple[Scope, int], ...]:
    if brief.industry and brief.job:
        return STAGES
    return ONLY_INDUSTRY if brief.industry else ONLY_JOB


def stage_name(scope: Scope, brief: ResearchBrief) -> str:
    if brief.industry and brief.job:
        return STAGE_NAMES[scope]
    return (ONLY_INDUSTRY_NAMES if brief.industry else ONLY_JOB_NAMES)[scope]


def rules(name: str, brief: ResearchBrief) -> str:
    return prompts.load(name, *prompts.only_answered(brief.industry, brief.job))


def show_questions(questions: list[ResearchQuestion]) -> str:
    return "\n".join(f"{q.question_id} [{q.slot}] {q.question}" for q in questions)


def plan_queries(
    brief: ResearchBrief,
    bank: list[Evidence],
    gaps: list[Slot],
    used: list[str],
    scope: Scope,
    llm: LLM,
    checked: datetime | None = None,
    avoid: set[str] | None = None,
) -> QueryPlan:
    """avoid를 지정하면 이미 근거를 얻은 사이트를 검색에서 제외한다."""
    user = "\n".join(
        [
            f"{group_line(brief.industry, brief.job)} / 업무: {brief.theme}",
            f"찾는 범위: {stage_name(scope, brief)}",
            f"오늘: {date.today():%Y.%m.%d} (최근 {number_setting('MAX_SOURCE_YEARS', MAX_SOURCE_YEARS):g}년 자료만 씀)",
            f"비슷한 산업: {', '.join(brief.similar_industries)}" if scope == "similar" else "",
            f"새 자료 찾기: 지난 확인은 {checked:%Y.%m.%d}" if checked else "",
            f"다른 출처 찾기: {', '.join(sorted(avoid)) or '아직 쓴 사이트 없음'}" if avoid is not None else "",
            "[새 자료를 찾을 질문]" if checked else "[답이 부족한 질문]",
            show_questions([q for q in brief.questions if q.slot in gaps]),
            "[모은 근거]",
            "\n".join(f"{','.join(e.question_ids)}: {e.summary}" for e in bank) or "없음",
            "[이미 쓴 검색어]",
            "\n".join(used) or "없음",
        ]
    )
    return llm.ask(rules("queries", brief), user, QueryPlan)


def select_hits(query: str, hits: list[Hit], questions: str, scope: Scope, brief: ResearchBrief, llm: LLM) -> list[Hit]:
    listing = "\n".join(
        f"{n}. {h.title} ({h.url})\n   {h.snippet[:300]}" for n, h in enumerate(hits, 1)
    )
    user = f"검색어: {query}\n찾는 범위: {stage_name(scope, brief)}\n[질문]\n{questions}\n[검색 결과]\n{listing}"
    chosen = llm.ask(rules("select", brief), user, Selection).numbers
    return [hits[n - 1] for n in dict.fromkeys(chosen) if 1 <= n <= len(hits)]


def extract(hit: Hit, brief: ResearchBrief, llm: LLM, reader: PageReader) -> tuple[str, list[Evidence]]:
    """페이지의 글과 검사를 통과한 근거를 반환한다. 번호와 출처는 저장할 때 지정한다."""
    fetched_published: str | None = None
    if hit.text:
        page = hit.text[:MAX_PAGE]
    elif hasattr(reader, 'read_with_published'):
        raw_page, fetched_published = reader.read_with_published(hit.url)
        page = raw_page[:MAX_PAGE]
    else:
        page = reader.read(hit.url)[:MAX_PAGE]
    if len(page) < MIN_PAGE:
        return page, []
    choices = [*dict.fromkeys(filter(None, (*industries(), brief.industry))), COMMON]
    user = "\n".join(
        [
            group_line(brief.industry, brief.job),
            f"[산업 목록]\n{', '.join(choices)}",
            f"[질문]\n{show_questions(brief.questions)}",
            f"[웹페이지] {hit.title} ({hit.url})",
            page,
        ]
    )
    result = llm.ask(rules("extract", brief), user, Extraction)
    published = result.published
    if not date_is_real(published, page) and any(f.relevance for f in result.findings):
        # 본문에서 확인되지 않은 날짜는 페이지 정보에서 찾는다.
        published = fetched_published if fetched_published is not None else reader.published(hit.url)
    score = reliability(hit.url, result.kind, result.is_ad)
    known = {q.question_id for q in brief.questions}

    def industry(name: str) -> str:
        # 알 수 없는 산업은 가장 먼 범위로 처리한다.
        return name if name in choices else COMMON

    def ai_use(text: str) -> str:
        # 원문에 없거나 AI가 나오지 않는 문장은 AI 활용의 근거로 인정하지 않는다.
        return text if quote_is_real(text, page) and mentions_ai(text) else ""

    allowed = {scope for scope, _ in stages(brief)}

    return page, [
        Evidence(
            evidence_id="E000",
            question_ids=[i for i in f.question_ids if i in known],
            url=hit.url,
            title=hit.title,
            publisher=result.publisher,
            published=published,
            summary=f.summary,
            quote=f.quote,
            ai_use=ai_use(f.ai_use),
            relevance=f.relevance,
            reliability=score,
            kind=result.kind,
            industry=industry(f.industry),
            scope=scope_of(industry(f.industry), brief),
        )
        for f in result.findings
        if score
        and f.same_job
        and f.relevance
        and known & set(f.question_ids)
        and quote_is_real(f.quote, page)
        and scope_of(industry(f.industry), brief) in allowed
    ]


def borrow(
    brief: ResearchBrief,
    bank: list[Evidence],
    scope: Scope,
    store: Store,
    llm: LLM,
    since: datetime | None = None,
) -> list[Evidence]:
    """다른 산업의 같은 직무에서 모은 근거 중 현재 질문에 답하는 것을 선택한다. since를 지정하면 이후에 모은 근거만 확인한다."""
    have = {e.key for e in bank}
    shelf = [
        e
        for e in store.load_job_evidence(brief.job_key, since)
        if scope_of(e.industry, brief) == scope
        and e.key not in have
        and e.ai_use is not None
        and is_recent(e) is not False
    ][:MAX_BORROW]
    if not shelf:
        return []
    listing = "\n".join(f"{n}. ({e.industry}) {e.summary}" for n, e in enumerate(shelf, 1))
    user = "\n".join(
        [
            f"{group_line(brief.industry, brief.job)} / 업무: {brief.theme}",
            f"[질문]\n{show_questions(brief.questions)}",
            f"[모아 둔 근거]\n{listing}",
        ]
    )
    known = {q.question_id for q in brief.questions}
    chosen: dict[int, list[str]] = {}
    for match in llm.ask(rules("match", brief), user, Matching).matches:
        ids = [i for i in dict.fromkeys(match.question_ids) if i in known]
        if ids and 1 <= match.number <= len(shelf):
            chosen[match.number] = ids
    return [
        shelf[n - 1].model_copy(update={"question_ids": ids, "scope": scope})
        for n, ids in chosen.items()
    ]


def research(
    brief: ResearchBrief,
    store: Store,
    llm: LLM,
    search: SearchProvider,
    reader: PageReader,
    log: Callable[[str], None] = print,
    may_search: bool = True,
    checked: datetime | None = None,
    tried: bool = False,
) -> tuple[ResearchBrief, list[Slot]]:
    """수정한 요구사항과 근거가 부족한 칸을 반환한다.

    범위마다 저장된 직무 자료를 먼저 확인하고, 부족할 때만 검색한다.
    그래도 부족한 칸은 이미 사용한 사이트를 제외하고 RETRIES번 더 검색한다.
    tried: 이전에 모든 범위를 검색했으면 True. 저장된 자료를 확인한 뒤 부족한 칸만 검색한다.
    may_search: False이면 저장된 자료만 확인한다.
    checked: 지정하면 근거가 충분해도 이후의 새 자료를 범위마다 한 번씩 검색한다.
    """
    bank = store.load_evidence(brief.key)
    seen = {e.url for e in bank}
    # 이전에 사용한 검색어는 반복하지 않는다.
    used = store.load_queries(brief.key)
    years = number_setting("MAX_SOURCE_YEARS", MAX_SOURCE_YEARS)
    since = (checked - OVERLAP).date() if checked else date.today() - timedelta(days=min(years, 50) * 365.25)

    def add(evidence: Evidence, origin: str) -> None:
        evidence = evidence.model_copy(update={
                "evidence_id": f"E{len(bank) + 1:03d}",
                "origin": origin,
                "collected": evidence.collected or date.today().isoformat(),
            }
        )
        store.add_evidence(brief, evidence)
        bank.append(evidence)

    def read(hit: Hit) -> tuple[str, list[Evidence]] | None:
        """페이지 하나의 읽기 실패로 조사를 중단하지 않는다. 비용 상한과 키 문제는 중단한다."""
        try:
            return extract(hit, brief, llm, reader)
        except LLMStop:
            raise
        except LLMError:
            return None

    def pick(query: str, questions: str, scope: Scope, avoid: set[str]) -> tuple[list[Hit], list[Hit]]:
        """검색 결과와 읽을 페이지를 선택한다."""
        hits = [h for h in search.search(query, since) if h.url not in seen and site(h.url) not in avoid]
        return hits, select_hits(query, hits, questions, scope, brief, llm) if hits else []

    def look(gaps: list[Slot], scope: Scope, avoid: set[str] | None = None, label: str = "") -> None:
        """한 번 검색하고 선택한 페이지에서 근거를 추가한다."""
        nonlocal brief, used
        plan = plan_queries(brief, bank, gaps, [] if checked else used, scope, llm, checked, avoid)
        revised = {} if checked else {r.question_id: r.question for r in plan.revised}
        asked = [
            q.model_copy(update={"question": revised.get(q.question_id, q.question)})
            for q in brief.questions
        ]
        brief = brief.model_copy(update={"questions": asked})

        questions = show_questions([q for q in brief.questions if q.slot in gaps])
        pages: list[Hit] = []
        used += plan.queries
        with ThreadPoolExecutor(max_workers=QUERIES_PER_ROUND) as pool:
            picked = list(pool.map(lambda query: pick(query, questions, scope, avoid or set()), plan.queries))
        for query, (hits, chosen) in zip(plan.queries, picked, strict=True):
            # 다른 검색어와 같은 페이지를 선택했으면 해당 페이지를 제외하고 다시 선택한다.
            if any(h.url in seen for h in chosen):
                hits = [h for h in hits if h.url not in seen]
                chosen = select_hits(query, hits, questions, scope, brief, llm) if hits else []
            seen.update(h.url for h in chosen)
            pages += chosen

        with ThreadPoolExecutor(max_workers=READERS) as pool:
            results = list(pool.map(read, pages))
        before = len(bank)
        for page, found in filter(None, results):
            if checked and any(is_copy(e.quote, page) for e in bank):
                # 이미 모은 보도자료를 옮긴 글은 새 자료로 처리하지 않는다.
                continue
            origin = origin_of(found[0].url, page, bank) if found else ""
            for evidence in found:
                add(evidence, origin)
        store.update_research(brief, used)
        log(
            f"  조사({label or stage_name(scope, brief)}, {search.name}): {' | '.join(plan.queries)}"
            f" → {len(pages)}쪽, 근거 {len(bank) - before}개"
        )
        if skipped := results.count(None):
            log(f"  오류로 건너뛴 페이지: {skipped}쪽")

    for scope, rounds in stages(brief):
        if not checked and not missing_slots(brief, bank, scope):
            break
        borrowed = borrow(brief, bank, scope, store, llm, checked)
        if checked:
            borrowed = [b for b in borrowed if not any(is_copy(e.quote, b.quote) for e in bank)]
        for evidence in borrowed:
            copied = next((e.origin for e in bank if is_copy(e.quote, evidence.quote)), evidence.origin)
            add(evidence, copied)
            seen.add(evidence.url)
        if borrowed:
            log(f"  모아 둔 직무 자료({stage_name(scope, brief)})에서 근거 {len(borrowed)}개를 다시 씁니다.")

        for _ in range((1 if checked else rounds) if may_search and not tried else 0):
            gaps = list(REQUIRED) if checked else missing_slots(brief, bank, scope)
            if not gaps:
                break
            if not used and not checked:
                # 첫 검색에는 실습 질문도 포함한다.
                gaps = list(dict.fromkeys(q.slot for q in brief.questions))
            look(gaps, scope)

        if checked and not missing_slots(brief, bank, scope):
            # 리포트에 사용하는 범위까지만 새 자료를 검색한다.
            break

    for n in range(RETRIES if may_search and not checked else 0):
        gaps = missing_slots(brief, bank)
        if not gaps:
            break
        try:
            look(gaps, stages(brief)[-1][0], used_sites(brief, bank, gaps), f"다른 출처 다시 찾기 {n + 1}/{RETRIES}")
        except (LLMStop, SearchKeyError):
            raise
        except (LLMError, SearchError) as e:
            if empty_slots(brief, bank):
                raise
            log(f"  다시 찾다가 멈췄습니다. 모은 근거로 이어서 합니다. {e}")
            break

    if checked:
        store.mark_checked(brief.key)
    elif may_search:
        store.finish_research(brief.key)
    return brief, missing_slots(brief, bank)
