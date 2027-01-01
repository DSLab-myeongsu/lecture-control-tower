"""단계 사이에 전달하는 데이터 형식"""

from datetime import datetime
from typing import Annotated, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

LectureId = Literal["agent", "chatgpt", "data"]
# 시나리오, 활용 방법, 실습 과제
Slot = Literal["scenario", "method", "exercise"]
# 난이도 문항과 동일한 이름
Level = Literal["입문", "초급", "기본", "중급", "심화"]


class StrictModel(BaseModel):
    """정의하지 않은 항목은 거부하여 이름이나 이메일이 포함되지 않도록 한다."""

    model_config = ConfigDict(extra="forbid")


# 페르소나

NO_ANSWER = "답하지 않음"


def group_line(industry: str, job: str) -> str:
    """모델에 전달하는 그룹 정보"""
    return f"산업: {industry or NO_ANSWER} / 직무: {job or NO_ANSWER}"


class Persona(StrictModel):
    """답이 같은 그룹에 속하면 내용이 동일한 페르소나"""

    lecture_id: LectureId
    # 답하지 않은 경우 빈 문자열
    industry: str
    job: str
    level: Level
    # 모델이 추론한 업무이므로 사실로 사용하지 않는다.
    inferred_tasks: list[str] = []

    @property
    def group_id(self) -> str:
        """값이 같으면 동일한 리포트를 받는다."""
        return "|".join((self.lecture_id, self.industry, self.job, self.level))

    @property
    def answered(self) -> list[str]:
        """산업과 직무 중 답한 항목. 비어 있으면 리포트 대신 요약본을 제공한다."""
        return [answer for answer in (self.industry, self.job) if answer]


# 강의 맥락


# 강의 자료 PDF의 첫 쪽과 끝 쪽
PageRange = tuple[int, int]


class LectureItem(StrictModel):
    """강의 항목. 번호는 변경하거나 재사용하지 않으며, 내용을 수정하면 revision을 올린다."""

    revision: int = Field(ge=1)
    # 교시
    period: int = Field(ge=1)
    title: str
    pages: list[PageRange] = Field(min_length=1)
    # 강의 자료 안에서 서로 달라 확인 전까지 리포트에 사용하지 않는 내용
    unconfirmed: list[str] = []


class ConceptCard(LectureItem):
    concept_id: str = Field(pattern=r"^C\d{2,3}$")
    summary: str


class PracticeCard(LectureItem):
    practice_id: str = Field(pattern=r"^P\d{2,3}$")
    # 유지할 기술
    skill: str
    steps: list[str]
    # steps와 순서가 같다.
    step_pages: list[PageRange]
    tools: list[str]
    # 그룹에 맞게 변경할 수 있는 데이터와 상황
    swappable: list[str]
    # 미리 필요한 경험. 과제의 안내에만 사용하고 실습을 고르는 기준으로는 사용하지 않는다.
    prerequisites: list[str]

    @model_validator(mode="after")
    def check_step_pages(self) -> Self:
        if len(self.steps) != len(self.step_pages):
            raise ValueError(f"{self.practice_id}: 단계마다 쪽 번호가 하나씩 있어야 합니다.")
        return self


class ExcludedPages(StrictModel):
    pages: list[PageRange]
    reason: str


class LectureContext(StrictModel):
    """강의마다 한 번 만들어 공유하며, 강의 자료가 바뀌면 해당 항목만 수정한다."""

    lecture_id: LectureId
    title: str
    page_count: int
    concepts: list[ConceptCard]
    practices: list[PracticeCard]
    # 표지, 다른 강의의 시간표 등 제외한 쪽
    excluded: list[ExcludedPages]
    # 강의에서 삭제된 항목의 번호. 재사용하지 않는다.
    retired: list[str] = []
    # 담당자의 검수 여부
    reviewed: bool = False

    @model_validator(mode="after")
    def check_items(self) -> Self:
        ids = [c.concept_id for c in self.concepts] + [p.practice_id for p in self.practices]
        if len(ids) != len(set(ids)):
            raise ValueError("같은 번호의 항목이 있습니다.")

        covered = [
            page
            for item in (*self.concepts, *self.practices, *self.excluded)
            for first, last in item.pages
            for page in range(first, last + 1)
        ]
        missing = sorted(set(range(1, self.page_count + 1)) - set(covered))
        outside = sorted(p for p in set(covered) if not 1 <= p <= self.page_count)
        if missing or outside:
            raise ValueError(f"목록에 없는 쪽: {missing}, 강의 자료에 없는 쪽: {outside}")
        return self

    def items(self) -> dict[str, ConceptCard | PracticeCard]:
        return {c.concept_id: c for c in self.concepts} | {p.practice_id: p for p in self.practices}


class SummaryRow(StrictModel):
    """요약 표의 한 줄. 여섯 교시가 한 쪽에 들어가도록 본문은 세 문장 이내로 작성한다."""

    period: int
    name: str
    # 가장 먼저 읽는 핵심 문장
    headline: str
    # 오늘 배운 내용
    body: str
    # 순서가 중요한 교시에만 작성하는 단계
    flow: list[str] = Field(max_length=4)
    # 핵심 포인트
    points: list[str]
    # 핵심 개념 페이지
    pages: list[PageRange] = Field(min_length=1)


class SummaryWord(StrictModel):
    word: str
    meaning: str


class LectureSummary(StrictModel):
    """모든 수강생에게 동일하게 제공하는 강의 요약. 한 쪽을 목표로 작성한다."""

    rows: list[SummaryRow]
    # 핵심 용어 정리
    words: list[SummaryWord]


# 강의 자료 관리. 담당자가 승인한 초안만 강의 맥락과 요약에 반영한다.


class DeckDiff(StrictModel):
    """이전 강의 자료와 새 강의 자료의 쪽별 비교 결과"""

    # 이전 쪽 번호와 새 쪽 번호
    pairs: dict[int, int]
    # 내용이 바뀐 쪽(새 번호)
    changed: list[int]
    # 추가된 쪽(새 번호)
    added: list[int]
    # 삭제된 쪽(이전 번호)
    removed: list[int]

    @property
    def shifted(self) -> list[int]:
        """내용은 같고 쪽 번호만 바뀐 쪽(새 번호)"""
        changed = set(self.changed)
        return [new for old, new in self.pairs.items() if old != new and new not in changed]

    @property
    def is_empty(self) -> bool:
        return not (self.changed or self.added or self.removed or self.shifted)


# 추가, 내용 변경, 슬라이드만 변경, 삭제
ChangeKind = Literal["new", "edited", "same", "removed"]


class ItemChange(StrictModel):
    """강의 항목의 변경 정보. 수정한 내용은 LectureDraft.context에 저장한다."""

    item_id: str
    kind: ChangeKind
    reason: str
    # 이 항목을 사용한 리포트를 다시 만들지 여부
    rewrite: bool = False


class LectureDraft(StrictModel):
    lecture_id: LectureId
    file_name: str
    created_at: datetime
    # 초안을 만들 때의 강의 맥락. 이후에 바뀌었으면 승인하지 않는다.
    base: str
    # 처음 등록하는 강의에는 없다.
    diff: DeckDiff | None
    context: LectureContext
    items: list[ItemChange]
    summary: LectureSummary
    # 요약에서 바뀐 교시와 이유
    rows: dict[int, str]
    words_changed: bool = False
    # 요약이 목표한 한 쪽에 들어가는지 여부. 넘어도 승인할 수 있다.
    fits: bool = True
    # 담당자가 확인해야 하는 내용
    warnings: list[str] = []
    cost_usd: float = 0.0


def text(limit: int, meaning: str):
    """모델이 작성하는 문장. 안내한 길이를 조금 넘는 경우까지 허용한다."""
    return Annotated[
        str,
        Field(min_length=1, max_length=round(limit * 1.3), description=f"{meaning}. {limit}자 이내"),
    ]


# 탐색 요구사항


class WorkStep(StrictModel):
    """시나리오와 활용 방법이 함께 쓰는 업무 단계."""

    name: text(8, "업무 단계의 이름. 명사형. 예: 시장 조사")
    concept_ids: list[str] = Field(
        min_length=1, max_length=2, description="이 단계에 적용할 강의 개념 번호. 예: C26"
    )
    need: text(60, "이 단계에서 겪는 불편과 AI에 맡길 부분")


class ResearchQuestion(StrictModel):
    question_id: str = Field(description="Q1부터 차례로")
    slot: Slot
    question: text(80, "웹에서 답을 찾을 수 있는 질문")


class BriefDraft(StrictModel):
    theme: text(25, "네 단계를 묶는 업무. 예: 할인 행사 준비")
    steps: list[WorkStep] = Field(min_length=4, max_length=4)
    practice_id: str = Field(description="응용 과제로 쓸 실습 번호 1개")
    questions: list[ResearchQuestion] = Field(min_length=3, max_length=6)
    similar_industries: list[str] = Field(
        min_length=1, max_length=3, description="업무 환경이 비슷한 산업. 가까운 순서로"
    )


class ResearchBrief(BriefDraft):
    """산업과 직무가 같으면 수준이 달라도 공유하는 탐색 요구사항"""

    lecture_id: LectureId
    # 답하지 않은 경우 빈 문자열
    industry: str
    job: str
    inferred_tasks: list[str]

    @property
    def key(self) -> str:
        return "|".join((self.lecture_id, self.industry, self.job))

    @property
    def job_key(self) -> str:
        """산업이 달라도 직무가 같으면 공유하는 근거의 key"""
        return "|".join((self.lecture_id, self.job))


# 조사와 근거 저장(evidence bank)

# 검색 범위. 같은 산업, 비슷한 산업, 산업과 관계없는 자료의 순서로 넓힌다.
Scope = Literal["same", "similar", "common"]


class Evidence(StrictModel):
    evidence_id: str = Field(pattern=r"^E\d{3}$")
    question_ids: list[str]
    url: str
    title: str
    publisher: str
    # 알 수 없으면 빈 문자열
    published: str
    # 다음 검색을 정할 때 사용한다.
    summary: str
    # 작성과 검증에 사용하는 원문의 문장
    quote: str
    # AI를 어떤 업무에 어떻게 썼는지 나온 원문의 문장. 나오지 않으면 빈 문자열, 이 항목이 없던 이전 자료는 None이다.
    ai_use: str | None = None
    relevance: int = Field(ge=0, le=2)
    reliability: int = Field(ge=0, le=2)
    # public, academic, company, press, other
    kind: str = "press"
    # 최초 출처. 같은 보도자료를 실은 기사는 값이 동일하다.
    origin: str = ""
    # 근거가 다루는 산업. 여러 산업에 해당하면 '공통'이다.
    industry: str
    # 리포트를 받을 그룹의 산업과 가까운 정도
    scope: Scope
    # 처음 모은 날. 작성일을 알 수 없는 자료의 사용 기간을 계산할 때 사용한다.
    collected: str = ""

    @property
    def key(self) -> str:
        """산업이나 번호가 달라도 같은 자료이면 값이 동일하다."""
        return f"{self.url}|{self.quote}"

    @property
    def passage(self) -> str:
        """작성, 검증, 승인에 함께 사용하는 원문. AI 활용 문장이 인용문에 없으면 앞에 붙인다."""
        if not self.ai_use or self.ai_use in self.quote:
            return self.quote
        return f"{self.ai_use} … {self.quote}"


# 콘텐츠 명세


class SectionSpec(StrictModel):
    slot: Slot
    # 작성에 사용할 수 있는 강의 항목 번호
    lecture_refs: list[str] = Field(min_length=1)
    evidence_ids: list[str]
    # 수준별 지시
    instructions: str


class ContentSpec(StrictModel):
    group_id: str
    sections: dict[Slot, SectionSpec]


# 리포트. 항목 하나가 templates/report.html.j2의 한 칸에 해당한다.


class ScenarioStep(StrictModel):
    concept_id: str = Field(description="연결되는 강의 개념 번호")
    concept_name: text(14, "그 개념의 짧고 쉬운 이름")
    concept_use: text(28, "강의에서 배운 것. 처음 보는 사람도 알 수 있는 말로 쓴 한 문장")
    apply: text(40, "배운 것을 이 업무에 적용한 모습. 누가 무엇을 하는지 드러나는 한 문장")


class Case(StrictModel):
    organization: text(15, "회사나 기관 이름")
    body: text(84, "어떤 업무에 AI를 어떤 방식으로 썼는지, 근거에 결과가 있으면 결과까지. 근거에 적힌 내용만 1~2문장. 회사 발표면 '~했다고 발표했습니다'로 쓴다")
    evidence_id: str

    @model_validator(mode="before")
    @classmethod
    def _drop_lesson(cls, data):
        """이전에 저장한 리포트의 '강의와 이어 보기' 문장은 사용하지 않는다."""
        return {k: v for k, v in data.items() if k != "lesson"} if isinstance(data, dict) else data


class ScenarioSection(StrictModel):
    steps: list[ScenarioStep] = Field(min_length=4, max_length=4)
    cases: list[Case] = Field(min_length=1, max_length=2)


class MethodStep(StrictModel):
    learned: text(26, "강의에서 배운 것. 쉬운 말로 푼 한 문장")
    tool: text(14, "쓰는 도구. 예: 대화형 AI")
    how: text(30, "배운 것을 이 업무에 쓰는 방법. 수강생이 할 행동으로 쓴 한 문장")
    instruction: text(42, "프롬프트에 그대로 넣을 핵심 지시 한 문장")
    concept_ids: list[str] = Field(min_length=1, max_length=2)


class PromptBox(StrictModel):
    step: int = Field(ge=1, le=4, description="이 프롬프트를 쓰는 업무 단계 번호")
    name: text(8, "프롬프트 이름. 예: 기획안")
    role: text(38, "역할. '너는 ~ 전문가야.'로 쓴다")
    context: text(62, "맥락. 수강생이 바꿔 넣을 곳은 [[지난 매출]]처럼 겹대괄호로 감싼다")
    task: text(42, "과업")
    review: text(42, "자기비판과 개선 지시")
    format: text(40, "출력 형식")


class MethodSection(StrictModel):
    steps: list[MethodStep] = Field(min_length=4, max_length=4)
    prompt: PromptBox
    tip: text(62, "자료와 고객 정보를 안전하게 다루는 방법 한 문장")
    tip_concept_id: str


class FlowBox(StrictModel):
    name: text(12, "도구나 역할의 이름")
    action: text(14, "하는 일. 명사형")


class ExerciseChange(StrictModel):
    lecture_step: int = Field(ge=1, description="강의 실습의 단계 번호")
    name: text(12, "바꿀 곳의 이름. 예: OpenAI")
    original: text(20, "강의에서 한 것. 명사형")
    changed: text(50, "내 업무로 바꾸는 방법. '수준별 지시'에 맞춰 쓰고, 그대로 쓸 값은 따옴표로 적는다")


class ExerciseSection(StrictModel):
    lead: text(22, "원래 실습의 결과물. 예: ‘AI 주간 동향 브리프’를")
    lead_accent: text(22, "바꾼 결과물. 예: ‘유통 주간 동향 브리프’로")
    intro: text(84, "강의에서 무엇을 만들었고, 이번에는 무엇을 바꿔 어느 업무 단계를 완성하는지")
    benefit: text(54, "해 보면 실무에서 무엇이 편해지는지. 효과의 크기는 말하지 않는다")
    flow: list[FlowBox] = Field(min_length=3, max_length=4)
    changes: list[ExerciseChange] = Field(min_length=3, max_length=4)
    done: list[text(14, "눈으로 확인할 수 있는 완료 기준")] = Field(min_length=3, max_length=3)
    next_step: text(62, "과제의 결과를 다른 업무 단계에 이어 쓰는 방법")


class ReportContent(StrictModel):
    scenario: ScenarioSection
    method: MethodSection
    exercise: ExerciseSection


# 검증


class Issue(StrictModel):
    slot: Slot
    problem: str = Field(description="어느 문장이 왜 잘못됐고 어떻게 고쳐야 하는지")


class OneSource(StrictModel):
    """다시 검색해도 근거의 출처가 1곳인 칸. 담당자가 출처를 확인하고 배포 여부를 정한다."""

    slot: Slot
    # 이 칸의 작성에 사용한 근거
    evidence: list[Evidence] = Field(min_length=1)


class StoredReport(StrictModel):
    """같은 그룹이 재사용하는 리포트. 수강생 정보는 저장하지 않는다."""

    group_id: str
    persona: Persona
    created_at: datetime
    # 사용한 강의 항목 번호와 작성 당시의 revision
    items: dict[str, int]
    step_names: list[str]
    practice_id: str
    content: ReportContent
    # 리포트에 사용한 근거
    evidence: list[Evidence]
    # 작성에 사용한 근거의 key. 새 자료의 유무를 비교한다.
    basis: list[str] = []
    # 다시 작성해도 남은 문제. 담당자가 승인해야 배포한다.
    issues: list[Issue] = []
    # 출처가 1곳인 칸. 담당자가 승인해야 배포한다.
    one_source: list[OneSource] = []
    # 문제가 없어도 담당자의 확인이 필요한지 여부
    must_review: bool = False
    # 담당자가 승인한 시각
    approved_at: datetime | None = None
    # 활용 방법에 참고한 근거 중 가장 먼 범위
    method_scope: Scope = "same"
    cost_usd: float = 0.0

    @property
    def held(self) -> bool:
        """담당자의 승인을 기다리는 상태인지 확인한다."""
        return (self.must_review or bool(self.issues or self.one_source)) and self.approved_at is None


class Draft(StrictModel):
    """작성 중인 리포트. 중단되면 다음 실행에서 이어서 작성한다."""

    report: StoredReport
    # 아직 검증하지 않은 칸
    unchecked: list[Slot]
