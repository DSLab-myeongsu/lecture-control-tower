"""업무에 맞는 강의 개념과 실습을 고르고 조사할 질문을 만든다."""

from app import prompts
from app.lecture.context import catalog
from app.providers.llm import LLM
from app.questions import industries
from app.schemas import NO_ANSWER, BriefDraft, LectureContext, Persona, ResearchBrief

SLOTS = ("scenario", "method", "exercise")


def check_brief(draft: BriefDraft, context: LectureContext, others: list[str]) -> None:
    concepts = {c.concept_id for c in context.concepts}
    practices = {p.practice_id for p in context.practices}
    unknown = {i for step in draft.steps for i in step.concept_ids} - concepts
    if unknown:
        raise ValueError(f"강의 목록에 없는 개념 번호입니다: {sorted(unknown)}")
    if draft.practice_id not in practices:
        raise ValueError(f"practice_id는 {sorted(practices)} 중 하나여야 합니다.")
    if len({step.concept_ids[0] for step in draft.steps}) < len(draft.steps):
        raise ValueError("네 단계의 첫 번째 개념은 서로 달라야 합니다.")
    if not set(draft.similar_industries) <= set(others):
        raise ValueError(f"similar_industries는 이 목록에서 고릅니다: {', '.join(others)}")
    ids = [q.question_id for q in draft.questions]
    if len(ids) != len(set(ids)):
        raise ValueError("question_id가 겹칩니다.")
    missing = set(SLOTS) - {q.slot for q in draft.questions}
    if missing:
        raise ValueError(f"질문이 없는 칸이 있습니다: {sorted(missing)}")


def make_brief(persona: Persona, context: LectureContext, llm: LLM) -> ResearchBrief:
    """산업과 직무가 같으면 같은 업무와 실습을 사용하므로 수준은 전달하지 않는다."""
    others = [i for i in industries() if i != persona.industry]
    user = "\n".join(
        [
            f"산업: {persona.industry or NO_ANSWER}",
            f"직무: {persona.job or NO_ANSWER}",
            f"추론한 업무: {' / '.join(persona.inferred_tasks)}",
            f"[다른 산업]\n{', '.join(others)}",
            "",
            "[강의 목록]",
            catalog(context),
        ]
    )
    draft = llm.ask(
        prompts.load("brief", *prompts.only_answered(persona.industry, persona.job)),
        user,
        BriefDraft,
        check=lambda d: check_brief(d, context, others),
    )
    return ResearchBrief(
        **draft.model_dump(),
        lecture_id=persona.lecture_id,
        industry=persona.industry,
        job=persona.job,
        inferred_tasks=persona.inferred_tasks,
    )
