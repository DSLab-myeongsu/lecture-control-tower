"""칸마다 사용할 강의 항목과 근거, 수준별 지시를 정한다. 모델은 사용하지 않는다."""

from dataclasses import dataclass

from app.research.evaluate import evidence_for
from app.schemas import (
    ContentSpec,
    Evidence,
    Level,
    Persona,
    ResearchBrief,
    SectionSpec,
)


@dataclass(frozen=True)
class ExerciseLevel:
    # 리포트에 그대로 표시하는 진행 방법
    guide: str
    # 작성 모델에 전달하는 지시
    instruction: str


# 모든 수준에 동일한 강의 실습을 제공하고, 경험이 많을수록 안내를 줄인다.
# 어느 수준에도 강의 실습에 없는 단계나 과제를 추가하지 않는다.
EXERCISE_LEVEL: dict[Level, ExerciseLevel] = {
    "입문": ExerciseLevel(
        "완성된 예시를 그대로 따라 하고, 따옴표 안의 낱말만 내 업무의 말로 바꿉니다.",
        "changed에는 그대로 입력하면 되는 완성된 문구를 따옴표로 준다. 수강생은 낱말만 바꾼다. 전문 용어는 쉬운 말로 푼다. "
        "예: 검색어에 “유통업 할인 행사 트렌드”를 넣습니다",
    ),
    "초급": ExerciseLevel(
        "완성된 문구의 빈칸만 내 업무의 내용으로 채웁니다.",
        "changed에는 문구를 주되, 수강생이 채울 곳을 [[행사 이름]]처럼 겹대괄호로 비운다. 전문 용어는 짧게 풀어 쓴다. "
        "예: 검색어에 “유통업 [[행사 이름]] 트렌드”를 넣습니다",
    ),
    "기본": ExerciseLevel(
        "강의의 예제 자료를 내 업무의 자료로 바꿔 끝까지 완성합니다.",
        "changed에는 강의의 예제 자료를 어떤 업무 자료로 바꿀지 쓰고, 바꾼 예를 하나 보인다. "
        "예: 검색어를 맡은 상품군으로 바꿉니다. 예시 “여름 의류 할인 트렌드”",
    ),
    "중급": ExerciseLevel(
        "설정과 조건을 직접 정합니다. 표에는 정할 것과 판단 기준만 있습니다.",
        "changed에는 완성된 문구나 설정값을 주지 않는다. 수강생이 정할 설정과 조건, 정할 때의 기준을 쓴다. "
        "예: 검색어와 검색 기간을 정합니다. 기준은 행사 준비에 쓸 소식이 빠지지 않는 것입니다",
    ),
    "심화": ExerciseLevel(
        "실습 전체를 직접 계획하고 결과까지 점검합니다. 표에는 스스로 답할 질문만 있습니다.",
        "changed에는 답을 주지 않고, 수강생이 계획하고 점검할 때 스스로 답할 질문을 쓴다. "
        "예: 어떤 검색어와 기간이어야 놓친 소식이 없다고 확인할 수 있습니까?",
    ),
}
# 과제에 빈칸을 제공하는 수준
BLANK_LEVEL: Level = "초급"
WRITING_LEVEL: dict[Level, str] = {
    "입문": "전문 용어는 쉬운 말로 풀고, 지시문은 한 가지 요청만 담는다.",
    "초급": "전문 용어를 처음 쓸 때 쉬운 말로 풀어 쓴다. 지시문에 조건을 하나 넣는다.",
    "기본": "강의에서 배운 용어를 쓰되, 처음 나올 때 쉬운 말로 풀어 쓴다. 지시문에 조건과 형식을 넣는다.",
    "중급": "지시문에 검증 기준을 넣고, 단계 사이에 결과를 넘기는 방법을 보여 준다.",
    "심화": "완료 기준, 예외 처리, 사람에게 넘기는 조건까지 지시문에 넣는다.",
}


def make_spec(persona: Persona, brief: ResearchBrief, bank: list[Evidence]) -> ContentSpec:
    concepts = list(dict.fromkeys(i for step in brief.steps for i in step.concept_ids))
    writing = WRITING_LEVEL[persona.level]
    refs = {"scenario": concepts, "method": concepts, "exercise": [brief.practice_id, *concepts]}
    notes = {
        "scenario": writing,
        "method": writing,
        "exercise": EXERCISE_LEVEL[persona.level].instruction,
    }
    return ContentSpec(
        group_id=persona.group_id,
        sections={
            slot: SectionSpec(
                slot=slot,
                lecture_refs=refs[slot],
                evidence_ids=[e.evidence_id for e in evidence_for(slot, brief, bank)],
                instructions=notes[slot],
            )
            for slot in refs
        },
    )
