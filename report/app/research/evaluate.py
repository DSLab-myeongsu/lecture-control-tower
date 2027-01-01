"""근거의 원문 일치, 신뢰도, 최신성, 칸별 충분성을 검사한다."""

import os
import re
from datetime import date
from urllib.parse import urlsplit

from app.schemas import Evidence, OneSource, ResearchBrief, Scope, Slot
from app.settings import where

# 가까운 순서로 정렬한 검색 범위
SCOPES: tuple[Scope, ...] = ("same", "similar", "common")
# 특정 산업에 한정되지 않은 근거
COMMON = "공통"

# 근거가 반드시 필요한 칸
REQUIRED: tuple[Slot, ...] = ("scenario", "method")
# 칸마다 필요한 근거 수
MIN_EVIDENCE = 2
# 칸마다 필요한 출처 수. 같은 보도자료를 실은 기사는 하나로 계산한다.
MIN_SITES = 2
# 다시 검색해도 기준에 미치지 못하면 근거가 있는 칸은 '출처 1곳'으로 표시하고 담당자의 승인을 받는다.
# 새 자료를 다시 확인하는 기본 주기(일)
CHECK_DAYS = 14
# 사용할 수 있는 자료의 기본 기간(년)
MAX_SOURCE_YEARS = 2
# 동일한 글로 판단하는 인용문의 최소 일치 비율
COPIED = 0.6

OFFICIAL = re.compile(r"(\.go\.kr|\.ac\.kr|\.re\.kr|\.gov|\.edu|\.int|(^|\.)oecd\.org)$")
PERSONAL = re.compile(r"(^|\.)(blog\.naver\.com|cafe\.naver\.com|tistory\.com|brunch\.co\.kr|velog\.io|medium\.com|reddit\.com|youtube\.com|namu\.wiki)$")

# AI를 쓴 이야기인지 확인하는 낱말. 'said'처럼 다른 낱말의 일부인 ai는 제외한다.
AI_WORD = re.compile(
    r"(?<![a-z])(?:gen|open)?ai(?![a-z])|인공지능|챗봇|chatbot|gpt|llm|머신러닝|기계학습|딥러닝|machine learning"
    r"|artificial intelligence|제미나이|gemini|클로드|claude|코파일럿|copilot",
    re.IGNORECASE,
)


def site(url: str) -> str:
    return (urlsplit(url).hostname or "").removeprefix("www.")


def squeeze(text: str) -> str:
    return re.sub(r"\s+", "", text)


def quote_is_real(quote: str, page: str) -> bool:
    """인용문이 원문에 그대로 있는지 확인한다. 띄어쓰기와 줄바꿈의 차이만 허용한다."""
    return len(squeeze(quote)) >= 15 and squeeze(quote) in squeeze(page)


def mentions_ai(text: str) -> bool:
    return AI_WORD.search(text) is not None


def is_old_format(bank: list[Evidence]) -> bool:
    """AI 활용 문장을 확인하지 않던 이전 버전의 조사인지 확인한다."""
    return any(e.ai_use is None for e in bank)


def reliability(url: str, kind: str, is_ad: bool) -> int:
    """2: 공공·학술 자료, 1: 언론이나 회사의 공식 자료, 0: 광고, 개인 글, 확인할 수 없는 출처"""
    host = site(url)
    if is_ad or PERSONAL.search(host):
        return 0
    if OFFICIAL.search(host):
        return 2
    return 1 if kind in ("company", "press", "public", "academic") else 0


def is_copy(quote: str, page: str) -> bool:
    """인용문의 대부분이 포함된 글은 같은 보도자료를 옮긴 것으로 판단한다. 일부 표현의 차이는 허용한다."""
    quote, page = squeeze(quote), squeeze(page)
    pieces = [quote[i : i + 6] for i in range(max(len(quote) - 5, 1))]
    return sum(p in page for p in pieces) >= len(pieces) * COPIED


def origin_of(url: str, page: str, bank: list[Evidence]) -> str:
    """이미 모은 근거와 같은 보도자료이면 해당 근거의 출처를, 아니면 현재 사이트를 반환한다."""
    return next((e.origin or site(e.url) for e in bank if is_copy(e.quote, page)), site(url))


class SettingError(RuntimeError):
    """설정값이 잘못된 경우의 오류"""


def number_setting(name: str, default: float) -> float:
    value = os.environ.get(name, "").strip()
    try:
        number = float(value) if value else default
    except ValueError:
        number = -1
    if not 0 <= number < float("inf"):
        raise SettingError(f"{where(name)}에는 {default:g}처럼 0 이상의 숫자만 적어 주세요: {value}")
    return number


def switch_setting(name: str, default: bool) -> bool:
    value = os.environ.get(name, "").strip().lower()
    if value not in ("", "yes", "no"):
        raise SettingError(f"{where(name)}에는 yes나 no만 적어 주세요: {value}")
    return value == "yes" if value else default


def years_old(published: str) -> float | None:
    """자료의 발행 후 경과 연수. 날짜를 알 수 없거나 미래이면 None이며, 월이 없으면 1월로 계산한다."""
    found = re.search(r"((?:19|20)\d{2})(?:\D{1,3}(\d{1,2}))?", published)
    if not found:
        return None
    year, month, today = int(found[1]), int(found[2] or 1), date.today()
    age = (today.year - year) + (today.month - month) / 12
    return age if age >= 0 and 1 <= month <= 12 else None


def date_is_real(published: str, page: str) -> bool:
    """모델이 답한 작성일의 연도가 본문에 없으면 추측일 수 있으므로 사용하지 않는다."""
    return years_old(published) is not None and re.search(r"(?:19|20)\d{2}", published)[0] in page


def is_recent(evidence: Evidence) -> bool | None:
    """정해진 기간 안의 자료인지 확인한다. 날짜를 알 수 없으면 None이지만, 모은 지 오래된 자료는 False이다."""
    limit = number_setting("MAX_SOURCE_YEARS", MAX_SOURCE_YEARS)
    age = years_old(evidence.published)
    if age is None:
        kept = years_old(evidence.collected)
        return False if kept is not None and kept > limit else None
    return age <= limit


def slots_of(evidence: Evidence, brief: ResearchBrief) -> set[Slot]:
    """근거를 사용할 수 있는 칸. 오래된 자료는 제외하고, 날짜나 AI를 쓴 방식을 알 수 없는 자료는 사례로 사용하지 않는다."""
    slots = {q.slot for q in brief.questions if q.question_id in evidence.question_ids}
    recent = is_recent(evidence)
    if recent is None or not evidence.ai_use:
        slots -= {"scenario"}
    return set() if recent is False else slots


def scope_of(industry: str, brief: ResearchBrief) -> Scope:
    """산업을 답하지 않은 그룹은 직무가 같으면 산업과 관계없이 가까운 자료로 처리한다."""
    if not brief.industry:
        return "same"
    if industry == brief.industry:
        return "same"
    return "similar" if industry in brief.similar_industries else "common"


def within(evidence: list[Evidence], scope: Scope) -> list[Evidence]:
    """지정한 범위까지의 근거. similar에는 같은 산업의 근거도 포함한다."""
    allowed = SCOPES[: SCOPES.index(scope) + 1]
    return [e for e in evidence if e.scope in allowed]


def is_enough(found: list[Evidence]) -> bool:
    sources = min(len({site(e.url) for e in found}), len({e.origin or site(e.url) for e in found}))
    return len(found) >= MIN_EVIDENCE and sources >= MIN_SITES


def missing_slots(brief: ResearchBrief, bank: list[Evidence], scope: Scope = "common") -> list[Slot]:
    """조사의 종료 시점이 일정하도록 근거의 충분성은 모델이 아닌 코드로 판단한다."""
    near = within(bank, scope)
    return [s for s in REQUIRED if not is_enough([e for e in near if s in slots_of(e, brief)])]


def empty_slots(brief: ResearchBrief, bank: list[Evidence]) -> list[Slot]:
    """사용할 수 있는 근거가 없는 칸. 하나라도 있으면 리포트를 만들지 않는다."""
    return [s for s in REQUIRED if not any(s in slots_of(e, brief) for e in bank)]


def used_sites(brief: ResearchBrief, bank: list[Evidence], slots: list[Slot]) -> set[str]:
    """지정한 칸에 모두 근거를 제공한 사이트. 다시 검색해도 출처 수가 늘지 않으므로 제외한다."""
    return set.intersection(*({site(e.url) for e in bank if s in slots_of(e, brief)} for s in slots))


def one_source(brief: ResearchBrief, bank: list[Evidence]) -> list[OneSource]:
    """근거는 있지만 출처가 1곳인 칸과 해당 근거"""
    return [
        OneSource(slot=slot, evidence=found)
        for slot in missing_slots(brief, bank)
        if (found := evidence_for(slot, brief, bank))
    ]


def evidence_for(slot: Slot, brief: ResearchBrief, bank: list[Evidence], limit: int = 5) -> list[Evidence]:
    """칸에 사용할 근거를 선택한다. 가까운 산업의 근거로 충분하면 먼 산업의 근거는 사용하지 않는다.

    같은 범위에서는 날짜 확인 여부, 관련성, 신뢰도, 최신순으로 선택한다.
    """
    found = [e for e in bank if slot in slots_of(e, brief)]
    near = next((n for s in SCOPES if is_enough(n := within(found, s))), found)

    def order(e: Evidence) -> tuple:
        age = years_old(e.published)
        return SCOPES.index(e.scope), not is_recent(e), -e.relevance, -e.reliability, 99 if age is None else age

    # 나머지 조건이 같으면 나중에 모은 근거를 우선한다.
    return sorted(reversed(near), key=order)[:limit]


def is_expired(basis: list[str], brief: ResearchBrief, bank: list[Evidence]) -> bool:
    """리포트에 사용한 근거 중 사용 기간이 지난 것이 있는지 확인한다."""
    usable = {e.key for e in bank if slots_of(e, brief)}
    return any(key not in usable for key in basis)


def has_news(basis: list[str], brief: ResearchBrief, bank: list[Evidence]) -> bool:
    """질문에 직접 답하는 새 근거가 선택된 경우에만 리포트를 다시 작성한다."""
    chosen = [e for slot in REQUIRED for e in evidence_for(slot, brief, bank)]
    return any(e.relevance == 2 and e.key not in basis for e in chosen)


def shortage(brief: ResearchBrief, bank: list[Evidence], missing: list[Slot]) -> str:
    """담당자에게 표시할 근거 부족의 이유"""
    names = {"scenario": "실무 적용 시나리오", "method": "실무 활용 방법", "exercise": "응용 실습 과제"}
    lines = []
    for slot in missing:
        found = [e for e in bank if slot in slots_of(e, brief)]
        same, similar, common = (sum(e.scope == s for e in found) for s in SCOPES)
        sites = len({e.origin or site(e.url) for e in found})
        if not brief.industry:
            # 산업을 구분하지 않고 검색한 경우
            places = ""
        elif not brief.job:
            places = f" (같은 산업 {same}, 유사 업종 {similar})"
        else:
            places = f" (같은 산업 {same}, 유사 업종 {similar}, 직무 공통 {common})"
        lines.append(
            f"{names[slot]}: 근거 {len(found)}개, 출처 {sites}곳{places}. "
            f"기준은 근거 {MIN_EVIDENCE}개, 출처 {MIN_SITES}곳"
        )
    ages = [is_recent(e) for e in bank]
    if ages.count(False):
        lines.append(f"오래되어 쓰지 않은 자료: {ages.count(False)}개")
    if ages.count(None):
        lines.append(f"작성일을 알 수 없어 사례로 쓰지 않은 자료: {ages.count(None)}개")
    return "\n".join(lines)
