"""강의 후 설문을 제출한 수강생에게 제공할 PDF를 찾는다."""

import json
import threading
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path

from app.intake import KOREA, kst_date_str, survey_files, to_persona
from app.lecture.context import is_registered, load_context
from app.pipeline import find_report
from app.questions import LECTURES
from app.report.handout import Handouts, file_name, summary_name
from app.report.render import REPORT_NAME
from app.schemas import LectureId
from app.store import Store


class DownloadError(RuntimeError):
    """수강생에게 그대로 표시하는 안내"""


_INDEX_LOCK = threading.Lock()
_INDEX_CACHE: dict[str, tuple[tuple[int, int], dict[str, int]]] = {}
_MAX_INDEX_FILES = 8


def _file_index(path: Path) -> dict[str, int] | None:
    try:
        info = path.stat()
    except OSError:
        return None
    sig = (info.st_size, info.st_mtime_ns)
    key = str(path.resolve())
    with _INDEX_LOCK:
        cached = _INDEX_CACHE.get(key)
        if cached is not None and cached[0] == sig:
            return cached[1]
    offsets: dict[str, int] = {}
    # 저장 중일 수 있는 개행 없는 마지막 줄은 읽지 않는다.
    with path.open("rb") as handle:
        while True:
            offset = handle.tell()
            raw = handle.readline()
            if not raw or not raw.endswith(b"\n"):
                break
            try:
                row = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, ValueError):
                continue
            if isinstance(row, dict):
                sid = row.get("submissionId")
                if isinstance(sid, str) and sid and sid not in offsets:
                    offsets[sid] = offset
    with _INDEX_LOCK:
        _INDEX_CACHE.pop(key, None)
        _INDEX_CACHE[key] = (sig, offsets)
        while len(_INDEX_CACHE) > _MAX_INDEX_FILES:
            _INDEX_CACHE.pop(next(iter(_INDEX_CACHE)))
    return offsets


def find_row(path: Path, submission_id: str) -> dict | None:
    """제출 번호가 같은 응답. 같은 번호가 여러 개이면 처음 저장된 응답을 사용한다."""
    if not submission_id or not path.exists():
        return None
    offsets = _file_index(path)
    if offsets is None or submission_id not in offsets:
        return None
    with path.open("rb") as handle:
        handle.seek(offsets[submission_id])
        raw = handle.readline()
        if not raw or not raw.endswith(b"\n"):
            return None
        try:
            row = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return None
        return row if isinstance(row, dict) and row.get("submissionId") == submission_id else None


class Downloads:
    def __init__(self, database: Path, store: Store, handouts: Handouts, days: int, say: Callable[[str, str], None]):
        """days는 강의 후 설문을 제출한 날을 포함하여 내려받을 수 있는 일수이다."""
        self.responses = survey_files(database)[0]
        self.evaluations = self.responses.with_name(
            self.responses.name.removesuffix(".responses.jsonl") + ".evaluations.jsonl"
        )
        self.store, self.handouts, self.days, self.say = store, handouts, days, say

    def find(self, submission_id: str, evaluation_id: str, now: datetime | None = None) -> tuple[bytes, str]:
        """승인된 리포트가 있으면 리포트를, 없으면 요약본을 파일 이름과 함께 반환한다."""
        evaluation = find_row(self.evaluations, evaluation_id)
        if evaluation is None or evaluation.get("course") not in LECTURES:
            raise DownloadError("강의 후 설문조사에 먼저 참여해 주세요.")
        today = (now or datetime.now(KOREA)).astimezone(KOREA).date()
        if kst_date_str(evaluation.get("submittedAt")) < (today - timedelta(days=self.days - 1)).isoformat():
            raise DownloadError("추가 자료를 받을 수 있는 기간이 지났습니다.")
        course = evaluation["course"]
        lecture_id = LECTURES[course]
        if not is_registered(lecture_id):
            raise DownloadError("아직 준비된 추가 자료가 없습니다.")
        try:
            row = find_row(self.responses, submission_id) or self.online_answer(evaluation)
            found = self.report(row, course, lecture_id)
        except Exception as e:  # noqa: BLE001
            # 리포트에 문제가 있어도 요약본은 제공한다.
            self.say(f"리포트를 내보내지 못해 요약본을 제공합니다. {e or type(e).__name__}", "")
            found = None
        return found or (self.handouts.summary(lecture_id).read_bytes(), summary_name(lecture_id))

    def online_answer(self, evaluation: dict) -> dict | None:
        """제출 번호가 없는 온라인 수강생의 강의 전 설문을 전화번호 끝 4자리로 찾는다.

        같은 번호의 응답이 여러 개이면 다른 수강생의 리포트일 수 있으므로 사용하지 않는다.
        """
        seat = evaluation.get("answers", {})
        if seat.get("seat_area") != "online" or not evaluation.get("runId"):
            return None
        found = []
        for submission_id in _file_index(self.responses) or {}:
            row = find_row(self.responses, submission_id)
            if (
                row
                and row.get("course") == evaluation["course"]
                and row.get("runId") == evaluation["runId"]
                and row["answers"].get("seat_area") == "online"
                and row["answers"].get("seat") == seat.get("seat")
            ):
                found.append(row)
        return found[0] if len(found) == 1 else None

    def report(self, row: dict | None, course: str, lecture_id: LectureId) -> tuple[bytes, str] | None:
        if row is None or row.get("course") != course:
            return None
        persona = to_persona(row)
        if not persona.answered:
            return None
        report = find_report(persona, self.store, load_context(lecture_id))
        if report is None or report.held:
            return None
        return self.handouts.report(report).read_bytes(), file_name(REPORT_NAME, *persona.answered)
