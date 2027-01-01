"""칸마다 지정된 강의 항목과 근거만 사용하여 리포트를 작성한다."""

import re
from collections.abc import Iterable

from app import prompts
from app.lecture.context import details, lecture_words, practice_words, words
from app.providers.llm import LLM, AnswerRefused
from app.report.spec import BLANK_LEVEL
from app.research.evaluate import mentions_ai
from app.schemas import (
    ContentSpec,
    Evidence,
    ExerciseSection,
    LectureContext,
    MethodSection,
    Persona,
    ResearchBrief,
    ScenarioSection,
    Scope,
    Slot,
    StrictModel,
    group_line,
)

SCHEMAS: dict[Slot, type[StrictModel]] = {
    "scenario": ScenarioSection,
    "method": MethodSection,
    "exercise": ExerciseSection,
}
# '합니다', '습니다'처럼 받침 ㅂ 뒤의 '니다'만 존댓말로 판단한다. '아니다', '지니다'는 제외한다.
WITH_B = "".join(chr(c) for c in range(ord("가"), ord("힣") + 1) if (c - ord("가")) % 28 == 17)
SENTENCE_END = r"(?=[”’\"')]*(?:[.!?]|$))"
# '-습니다' 어투와 다르게 '한다', '하는가', '해요'로 끝나는 문장을 찾는다. '캐나다' 같은 이름은 제외한다.
WRONG_TONE = re.compile(
    rf"(?:(?<![{WITH_B}]니)(?<!캐나)(?<!마)다|는가|은가|인가|[해어아예세네돼]요){SENTENCE_END}"
)
SCOPE_LABELS: dict[Scope, str] = {"same": "", "similar": "유사 업종", "common": "직무 공통"}
# 한글로 적은 도구 이름도 찾을 수 있도록 영어 이름과 연결한다.
KOREAN_NAMES = {
    "노션": "notion", "재피어": "zapier", "퍼플렉시티": "perplexity", "뤼튼": "wrtn",
    "미드저니": "midjourney", "코파일럿": "copilot", "슬랙": "slack", "클로드": "claude",
    "제미나이": "gemini", "챗GPT": "chatgpt",
}  # fmt: skip
# 강의에 없어도 도구 소개로 판단하지 않는 문서 프로그램, 메신저, 일상적인 영어 낱말
ORDINARY = set(
    "word powerpoint excel outlook teams forms onedrive onenote sharepoint zoom webex kakaotalk hancom acrobat "
    "windows mac chrome edge internet wifi "
    "monday tuesday wednesday thursday friday saturday sunday daily weekly monthly quarterly annual "
    "report summary draft final review check list table chart sheet page file folder form title subject body "
    "header footer note memo plan goal schedule date time name type status category keyword query filter search "
    "input output result answer question role context task format step process sample example template version "
    "high medium low yes no all none new old top best worst total average product brand customer order sales "
    "price stock store event sale campaign target message email mail link image video data team manager".split()
)
# 효과를 나타내는 수치. '최근 7일', '3안'처럼 조건이나 개수를 나타내는 숫자는 제외한다.
CHANGE = r"(줄|단축|절감|절약|감소|늘|증가|향상|개선|빨라|높아|상승|하락)"
EFFECT = re.compile(
    rf"(\d+(?:[.,]\d+)*)\s*(?:%|퍼센트|배(?![가-힣]*(?:송|포|치|경|달))|시간|분|일|주|개월)[^.!?]{{0,20}}?{CHANGE}"
)
NUMBER = re.compile(r"\d+(?:[.,]\d+)*")


def plain(text: str) -> str:
    """회사 이름을 비교할 때 띄어쓰기, 대소문자, '(주)'의 차이를 무시한다."""
    return re.sub(r"\(주\)|㈜|주식회사|\s", "", text).lower()


def tool_names(text: str) -> set[str]:
    """제품 이름으로 보이는 낱말. KPI, B2B 같은 줄임말과 소문자 낱말은 제외한다."""
    found = re.findall(r"[A-Za-z][A-Za-z0-9]*", text)
    names = {w for w in found if re.search("[a-z]", w) and re.search("[A-Z0-9]", w)}
    return names | {k for k in KOREAN_NAMES if k in text}


def strings(value) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        return [s for child in value.values() for s in strings(child)]
    if isinstance(value, list):
        return [s for child in value for s in strings(child)]
    return []


def sentences(value) -> list[str]:
    """번호를 적는 칸을 제외하고 수강생이 읽는 글만 모은다."""
    if isinstance(value, dict):
        return [s for key, child in value.items() if not key.endswith(("_id", "_ids")) for s in sentences(child)]
    if isinstance(value, list):
        return [s for child in value for s in sentences(child)]
    return [value] if isinstance(value, str) else []


def id_pattern(ids: Iterable[str]) -> str:
    """강의 항목과 근거를 구분하는 내부 번호. 'C250'이나 'AC25'의 일부는 제외한다."""
    return rf"(?<![A-Za-z0-9])(?:{'|'.join(map(re.escape, sorted(ids)))})(?![A-Za-z0-9])"


class Writer:
    def __init__(
        self,
        persona: Persona,
        brief: ResearchBrief,
        spec: ContentSpec,
        bank: list[Evidence],
        context: LectureContext,
        texts: dict[int, str],
        llm: LLM,
    ):
        self.persona, self.brief, self.spec = persona, brief, spec
        self.context, self.texts, self.llm = context, texts, llm
        self.bank = {e.evidence_id: e for e in bank}
        self.lecture_words = lecture_words(context, texts) | words(f"{persona.industry} {persona.job}")
        self.practice_words = practice_words(context)

    def sources(self, slot: Slot) -> str:
        """작성 모델과 검증 모델에 동일하게 전달하는 자료"""
        section = self.spec.sections[slot]
        steps = "\n".join(
            f"{n}. {s.name} (개념 {', '.join(s.concept_ids)}): {s.need}"
            for n, s in enumerate(self.brief.steps, 1)
        )
        quotes = "\n".join(
            f"{e.evidence_id} {e.publisher} {e.published} 「{e.title}」"
            f"{f' ({SCOPE_LABELS[e.scope]}, {e.industry})' if e.scope != 'same' else ''}: {e.passage}"
            for e in (self.bank[i] for i in section.evidence_ids)
        )
        return "\n\n".join(
            [
                f"{group_line(self.persona.industry, self.persona.job)} / 수준: {self.persona.level}",
                f"[업무] {self.brief.theme}\n{steps}",
                f"[수준별 지시]\n{section.instructions}",
                f"[근거]\n{quotes or '없음. 사례와 수치를 쓰지 않는다.'}",
                f"[강의 항목]\n{details(self.context, self.texts, section.lecture_refs)}",
            ]
        )

    def write(self, slot: Slot, done: dict[Slot, StrictModel], feedback: list[str]) -> StrictModel:
        """done은 이미 작성한 칸이며, 내용이 이어지도록 함께 전달한다."""
        parts = [self.sources(slot)]
        others = [f"{k}: {v.model_dump_json()}" for k, v in done.items() if k != slot]
        if others:
            parts.append("[이미 쓴 칸]\n" + "\n".join(others))
        if feedback:
            parts.append(f"[지난 초안]\n{done[slot].model_dump_json()}")
            parts.append("[고칠 점]\n" + "\n".join(f"- {f}" for f in feedback))
        try:
            return self.llm.ask(
                prompts.load("style", slot, *prompts.only_answered(self.persona.industry, self.persona.job)),
                "\n\n".join(parts),
                SCHEMAS[slot],
                check=lambda section: self.check(slot, section),
            )
        except AnswerRefused as e:
            if self.broken(slot, e.answer):
                raise
            # 남은 문제는 검증 단계에서 다시 찾아 담당자에게 표시한다.
            return e.answer

    def check(self, slot: Slot, section: StrictModel) -> None:
        """모델이 필요 없는 검사를 수행하고 발견한 문제를 한 번에 전달한다."""
        if problems := self.broken(slot, section) + self.problems(slot, section):
            raise ValueError("\n".join(f"- {p}" for p in problems))

    def broken(self, slot: Slot, section: StrictModel) -> list[str]:
        """강의나 근거의 번호가 잘못되어 리포트로 만들 수 없는 문제"""
        return getattr(self, f"_broken_{slot}")(section)

    def problems(self, slot: Slot, section: StrictModel) -> list[str]:
        """수정해야 하지만, 끝까지 남으면 담당자가 판단할 수 있는 문제"""
        # 수강생이 AI에 붙여 넣는 글은 '~해줘'로 작성하므로 어투를 검사하지 않는다.
        pasted = {"prompt": True, "steps": {"__all__": {"instruction"}}} if slot == "method" else None
        tone = [
            f"'-습니다'로 끝나는 문장이 아닙니다: {s}"
            for s in strings(section.model_dump(exclude=pasted))
            if WRONG_TONE.search(s)
        ]
        ids = re.compile(id_pattern([*self.context.items(), *self.bank]))
        numbered = [
            f"내부 번호가 문장에 있습니다. 번호를 빼고 내용을 쉬운 말로 쓰세요: {s}"
            for s in sentences(section.model_dump())
            if ids.search(s)
        ]
        return tone + numbered + getattr(self, f"_problems_{slot}")(section)

    def _outside(self, texts: list[str], known: set[str]) -> list[str]:
        """강의에 나오지 않은 도구를 찾는다."""
        known = known | ORDINARY
        names = {n for t in texts for n in tool_names(t) if KOREAN_NAMES.get(n, n.lower()) not in known}
        if not names:
            return []
        return [f"강의에 없는 도구입니다. 강의의 도구나 '대화형 AI', '문서 파일' 같은 말로 바꾸세요: {sorted(names)}"]

    def _effects(self, slot: Slot, texts: list[str]) -> list[str]:
        """근거에 없는 효과 수치를 찾는다."""
        quotes = " ".join(self.bank[i].passage for i in self.spec.sections[slot].evidence_ids)
        known = set(NUMBER.findall(quotes))
        return [
            f"근거에 없는 효과 수치입니다. 수치를 빼고 쓰세요: {text}"
            for text in texts
            if any(m[1] not in known for m in EFFECT.finditer(text))
        ]

    def _broken_scenario(self, section: ScenarioSection) -> list[str]:
        found = [
            f"steps {n}: concept_id는 {planned.concept_ids} 중 하나여야 합니다."
            for n, (written, planned) in enumerate(zip(section.steps, self.brief.steps, strict=True), 1)
            if written.concept_id not in planned.concept_ids
        ]
        allowed = self.spec.sections["scenario"].evidence_ids
        if any(case.evidence_id not in allowed for case in section.cases):
            found.append(f"사례의 evidence_id는 {allowed} 중 하나여야 합니다.")
        return found

    def _problems_scenario(self, section: ScenarioSection) -> list[str]:
        found = self._outside([s.apply for s in section.steps], self.lecture_words)
        found += self._effects("scenario", strings(section.model_dump(exclude={"cases"})))
        cases = [(c, self.bank[c.evidence_id]) for c in section.cases if c.evidence_id in self.bank]
        for case, evidence in cases:
            # 언론사는 기사를 작성한 곳이므로 사례의 회사로 인정하지 않는다.
            places = [evidence.passage, evidence.title]
            places += [evidence.publisher] if evidence.kind != "press" else []
            if plain(case.organization) not in plain(" ".join(places)):
                found.append(
                    f"근거 {case.evidence_id}의 원문과 제목에 없는 회사입니다: {case.organization}. "
                    "적힌 이름을 그대로 쓰세요."
                )
            known = set(NUMBER.findall(evidence.passage))
            if invented := [n for n in NUMBER.findall(case.body) if n not in known]:
                found.append(f"근거 {case.evidence_id}의 원문에 없는 수치입니다: {invented}")
            if not mentions_ai(case.body):
                found.append(
                    f"근거 {case.evidence_id}의 사례에 AI가 나오지 않습니다. "
                    "어떤 업무에 AI를 어떻게 썼는지 원문에 적힌 대로 쓰세요."
                )
        if len({c.evidence_id for c, _ in cases}) < len(cases) or len(
            {plain(c.organization) for c, _ in cases}
        ) < len(cases):
            found.append("같은 사례를 두 번 실었습니다. 다른 회사의 사례로 바꾸거나 하나만 쓰세요.")
        return found

    def _broken_method(self, section: MethodSection) -> list[str]:
        allowed = set(self.spec.sections["method"].lecture_refs)
        used = {i for step in section.steps for i in step.concept_ids} | {section.tip_concept_id}
        if used <= allowed:
            return []
        return [f"개념 번호는 {sorted(allowed)} 중에서 고릅니다: {sorted(used - allowed)}"]

    def _problems_method(self, section: MethodSection) -> list[str]:
        found = self._outside([s.tool for s in section.steps], self.practice_words)
        found += self._outside(strings(section.model_dump(exclude={"steps": {"__all__": {"tool"}}})), self.lecture_words)
        # 지시문의 수치는 수강생이 정하는 조건일 수 있어 검사하지 않는다.
        found += self._effects("method", [section.tip, *(s.how for s in section.steps)])
        if not re.search(r"\[\[.+?\]\]", section.prompt.context):
            found.append("prompt.context에 [[바꿀 내용]] 표시가 없습니다.")
        return found

    def _broken_exercise(self, section: ExerciseSection) -> list[str]:
        last = len(self.context.items()[self.brief.practice_id].steps)
        return [
            f"lecture_step은 {last} 이하여야 합니다: {c.name}" for c in section.changes if c.lecture_step > last
        ]

    def _problems_exercise(self, section: ExerciseSection) -> list[str]:
        found = self._outside(strings(section.model_dump()), self.lecture_words)
        found += self._effects(
            "exercise", [section.lead, section.lead_accent, section.intro, section.benefit, section.next_step]
        )
        blanks = any(re.search(r"\[\[.+?\]\]", c.changed) for c in section.changes)
        if self.persona.level == BLANK_LEVEL and not blanks:
            found.append("changed에 수강생이 채울 [[빈칸]]이 없습니다.")
        if self.persona.level != BLANK_LEVEL and blanks:
            found.append("이 수준의 과제에는 [[빈칸]]을 쓰지 않습니다.")
        return found
