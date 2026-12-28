"""prompts 폴더의 단계별 프롬프트를 읽는다."""

from functools import lru_cache
from pathlib import Path

PROMPTS = Path(__file__).parents[1] / "prompts"


@lru_cache(maxsize=64)
def _read_prompt(path: Path, mtime_ns: int) -> str:
    del mtime_ns
    return path.read_text(encoding="utf-8").strip()


def only_answered(industry: str, job: str) -> tuple[str, ...]:
    """산업과 직무 중 하나만 답한 그룹에 추가로 적용할 프롬프트의 이름"""
    if industry and job:
        return ()
    return ("only_industry",) if industry else ("only_job",)


def load(*names: str) -> str:
    parts: list[str] = []
    for name in names:
        path = PROMPTS / f"{name}.md"
        parts.append(_read_prompt(path, path.stat().st_mtime_ns))
    return "\n\n".join(parts)
