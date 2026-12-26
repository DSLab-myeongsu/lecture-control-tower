"""팀 서비스의 설문 문항(server/src/survey/questions.js)을 읽는다. 문항은 여기에 따로 저장하지 않는다."""

import json
import shutil
import subprocess
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from app.schemas import LectureId

QUESTIONS = Path(__file__).parents[2] / "server/src/survey/questions.js"
# 설문의 강의 이름과 강의 자료의 이름
LECTURES: dict[str, LectureId] = {"ai-agents": "agent", "chatgpt": "chatgpt", "data-intelligence": "data"}
# 수준을 정하는 경험 문항. 선택지는 낮은 단계부터 작성되어 있다.
EXPERIENCES = ("experience", "skills")
STEPS = 5
READ = "const { COURSES } = await import(process.argv[1]); process.stdout.write(JSON.stringify(COURSES));"


class QuestionsError(RuntimeError):
    """팀의 설문 문항을 읽을 수 없는 경우의 오류"""


@dataclass(frozen=True)
class Course:
    title: str
    # 경험 문항별 선택지
    experiences: tuple[list[str], ...]
    industries: list[str]
    # 직접 입력을 뜻하는 선택지
    other: str


@lru_cache(maxsize=1)
def courses() -> dict[LectureId, Course]:
    node = shutil.which("node")
    if node is None:
        raise QuestionsError("설문 문항을 읽을 Node.js를 찾지 못했습니다. 팀 서비스를 설치한 컴퓨터에서 실행하세요.")
    try:
        done = subprocess.run(
            [node, "--input-type=module", "-e", READ, QUESTIONS.as_uri()],
            capture_output=True,
            encoding="utf-8",
            timeout=30,
            check=True,
        )
        found = {LECTURES[c["slug"]]: read_course(c) for c in json.loads(done.stdout) if c["slug"] in LECTURES}
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError) as e:
        # Node.js의 오류 출력에서 원인이 적힌 줄만 표시한다.
        output = (getattr(e, "stderr", "") or "").splitlines()
        reason = next((line for line in output if "Error" in line and not line.startswith(" ")), e)
        raise QuestionsError(f"설문 문항을 읽지 못했습니다: {QUESTIONS}\n{reason}") from e
    if missing := LECTURES.values() - found.keys():
        raise QuestionsError(f"설문에 없는 강의가 있습니다: {', '.join(sorted(missing))}\n{QUESTIONS}")
    return found


def read_course(course: dict) -> Course:
    questions = {q["key"]: q for q in course["questions"]}
    experiences = tuple(questions[key]["options"] for key in EXPERIENCES)
    if any(len(options) != STEPS for options in experiences):
        raise ValueError(f"{course['title']}: 경험 문항의 선택지는 {STEPS}개여야 수준을 정할 수 있습니다.")
    industry = questions["industry"]
    return Course(course["title"], experiences, industry["options"], industry["otherLabel"])


def title(lecture_id: LectureId) -> str:
    return courses()[lecture_id].title


def industries() -> list[str]:
    """설문의 산업 선택지. 모든 강의에서 동일하다."""
    return courses()["agent"].industries
