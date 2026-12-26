"""prompts 폴더의 단계별 프롬프트를 읽는다."""

from pathlib import Path

PROMPTS = Path(__file__).parents[1] / "prompts"


def only_answered(industry: str, job: str) -> tuple[str, ...]:
    """산업과 직무 중 하나만 답한 그룹에 추가로 적용할 프롬프트의 이름"""
    if industry and job:
        return ()
    return ("only_industry",) if industry else ("only_job",)


def load(*names: str) -> str:
    return "\n\n".join((PROMPTS / f"{name}.md").read_text(encoding="utf-8").strip() for name in names)
