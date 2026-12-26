"""작성 모델과 다른 모델이 리포트를 강의와 근거에 대조한다."""

from app import prompts
from app.providers.llm import LLM
from app.report.write import Writer
from app.schemas import Issue, Slot, StrictModel


class Problems(StrictModel):
    problems: list[str]


def verify(slot: Slot, section: StrictModel, writer: Writer, llm: LLM) -> list[Issue]:
    user = f"{writer.sources(slot)}\n\n[초안: {slot}]\n{section.model_dump_json(indent=1)}"
    rules = prompts.load("verify", *prompts.only_answered(writer.persona.industry, writer.persona.job))
    found = llm.ask(rules, user, Problems).problems
    # 반복해서 수정해도 코드 검사에서 남은 문제
    found = writer.problems(slot, section) + found
    return [Issue(slot=slot, problem=p) for p in found if p.strip()]
