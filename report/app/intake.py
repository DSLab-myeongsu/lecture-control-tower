"""팀 서비스가 저장한 강의 전 설문 응답을 읽기 전용으로 조회한다."""

import json
import re
import threading
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path

from app.persona import decide_level
from app.questions import EXPERIENCES, LECTURES, courses
from app.schemas import Persona

KOREA = timezone(timedelta(hours=9))
# 직접 입력한 산업·직무의 최대 글자 수
MAX_OTHER = 30
# 답변이 없음을 뜻하는 입력
NOTHING = re.compile(r"[\W_]*(없음|없어요|없습니다|해당\s*없음|무응답)?[\W_]*")
# 직접 입력한 산업과 직무는 모델과 검색에 전달되므로 이메일, 전화번호, 링크는 사용하지 않는다.
CONTACT = re.compile(r"@|https?:|www\.|\.(com|net|org|kr|io)\b|\d{2,4}[-. )]*\d{3,4}[-. ]*\d{4}", re.IGNORECASE)


@dataclass(frozen=True)
class Answer:
    persona: Persona
    # 이름을 수집하지 않으므로 화면에는 좌석 번호를 표시한다.
    label: str


@dataclass
class Intake:
    answers: list[Answer] = field(default_factory=list)
    # 형식이 달라 읽지 못한 응답 수
    unread: int = 0


def survey_files(database: Path) -> tuple[Path, Path]:
    """응답 파일과 상태 파일의 경로. 이름 규칙은 server/src/survey/database.js와 동일하다."""
    base = re.sub(r"\.(?:jsonl|sqlite3?|db)$", "", str(database), flags=re.IGNORECASE)
    return Path(f"{base}.responses.jsonl"), Path(f"{base}.meta.json")


_INTAKE_CACHE_LOCK = threading.Lock()
_INTAKE_CACHE: dict[tuple[str, str], tuple[tuple[int, int] | None, tuple[int, int] | None, Intake]] = {}
_MAX_INTAKE_CACHE_ENTRIES = 16


def kst_date_str(value: object) -> str:
    """ISO 타임스탬프(UTC 포함)를 한국 시간 기준 YYYY-MM-DD 문자열로 바꾼다."""
    text = str(value or "").strip()
    if not text:
        return ""
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return text[:10]
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=KOREA)
    return parsed.astimezone(KOREA).date().isoformat()


def _file_signature(path: Path) -> tuple[int, int] | None:
    try:
        info = path.stat()
        return (info.st_size, info.st_mtime_ns)
    except OSError:
        return None


def read_intake(database: Path, days: int = 1, now: datetime | None = None) -> Intake:
    """최근 days일 안에 제출한 현재 회차의 응답만 제출 순서대로 반환한다."""
    responses, meta = survey_files(database)
    first_day = ((now or datetime.now(KOREA)).astimezone(KOREA) - timedelta(days=days - 1)).date().isoformat()
    cache_key = (str(responses.resolve()), first_day)
    resp_sig = _file_signature(responses)
    if resp_sig is None:
        with _INTAKE_CACHE_LOCK:
            _INTAKE_CACHE.pop(cache_key, None)
        return Intake()
    meta_sig = _file_signature(meta)
    with _INTAKE_CACHE_LOCK:
        cached = _INTAKE_CACHE.get(cache_key)
        if cached is not None and cached[0] == resp_sig and cached[1] == meta_sig:
            return Intake(answers=list(cached[2].answers), unread=cached[2].unread)

    found = Intake()
    meta_read_ok = True
    if meta_sig is not None:
        try:
            rounds = json.loads(meta.read_bytes()).get("surveyRounds", {})
        except (OSError, ValueError):
            rounds = {}
            meta_read_ok = False
    else:
        rounds = {}
    seen: set[str] = set()
    # 저장 중일 수 있는 마지막 줄(개행 미포함)은 다음 조회에서 읽는다.
    with responses.open(encoding="utf-8") as stream:
        lines = [raw_line[:-1] for raw_line in stream if raw_line.endswith("\n")]
    for line in lines:
        if not line.strip():
            continue
        try:
            row = json.loads(line)
            course, number = row["course"], row["submissionId"]
            if course not in LECTURES or kst_date_str(row["submittedAt"]) < first_day:
                continue
            if str(row.get("surveyRound", 1)) != str(rounds.get(course, 1)) or number in seen:
                continue
            area = "온라인" if row["answers"].get("seat_area") == "online" else "좌석"
            answer = Answer(to_persona(row), f"{area} {row['answers']['seat']}")
        except (ValueError, KeyError, TypeError, AttributeError):
            found.unread += 1
            continue
        seen.add(number)
        found.answers.append(answer)
    if meta_read_ok:
        with _INTAKE_CACHE_LOCK:
            _INTAKE_CACHE.pop(cache_key, None)
            _INTAKE_CACHE[cache_key] = (resp_sig, meta_sig, Intake(answers=list(found.answers), unread=found.unread))
            while len(_INTAKE_CACHE) > _MAX_INTAKE_CACHE_ENTRIES:
                _INTAKE_CACHE.pop(next(iter(_INTAKE_CACHE)))
    return found


def to_persona(row: dict) -> Persona:
    """설문 응답을 페르소나로 바꾼다. 연령대, 원하는 난이도, 관심 주제는 사용하지 않는다."""
    lecture_id, answers = LECTURES[row["course"]], row["answers"]
    course = courses()[lecture_id]
    steps = [options.index(answers[key]) + 1 for key, options in zip(EXPERIENCES, course.experiences, strict=True)]
    return Persona(
        lecture_id=lecture_id,
        industry=chosen(answers, "industry", course.other),
        job=chosen(answers, "job", course.other),
        level=decide_level(sum(steps)),
    )


def chosen(answers: dict, key: str, other: str) -> str:
    """산업이나 직무로 볼 수 없는 직접 입력은 답하지 않은 것으로 처리한다."""
    choice = answers.get(key) or ""
    if choice != other:
        return choice
    # '|'는 그룹 이름의 구분자이므로 다른 문자로 바꾼다.
    text = " ".join(str(answers.get(f"{key}_other") or "").replace("|", "/").split())
    return "" if len(text) > MAX_OTHER or CONTACT.search(text) or NOTHING.fullmatch(text) else text
