"""강의 후 설문을 제출한 수강생에게 제공할 PDF를 찾는다."""

import json
from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path

from app.intake import KOREA, survey_files, to_persona
from app.lecture.context import is_registered, load_context
from app.pipeline import find_report
from app.questions import LECTURES
from app.report.handout import Handouts, file_name, summary_name
from app.report.render import REPORT_NAME
from app.schemas import LectureId
from app.store import Store


class DownloadError(RuntimeError):
    """수강생에게 그대로 표시하는 안내"""


def find_row(path: Path, submission_id: str) -> dict | None:
    """제출 번호가 같은 응답. 같은 번호가 여러 개이면 처음 저장된 응답을 사용한다."""
    if not submission_id or not path.exists():
        return None
    # 저장 중일 수 있는 마지막 줄은 읽지 않는다.
    for line in path.read_text(encoding="utf-8").split("\n")[:-1]:
        # 전체 응답을 해석하지 않도록 번호가 있는 줄만 확인한다.
        if submission_id not in line:
            continue
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict) and row.get("submissionId") == submission_id:
            return row
    return None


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
        if str(evaluation.get("submittedAt"))[:10] < (today - timedelta(days=self.days - 1)).isoformat():
            raise DownloadError("추가 자료를 받을 수 있는 기간이 지났습니다.")
        course = evaluation["course"]
        lecture_id = LECTURES[course]
        if not is_registered(lecture_id):
            raise DownloadError("아직 준비된 추가 자료가 없습니다.")
        try:
            found = self.report(submission_id, course, lecture_id)
        except Exception as e:  # noqa: BLE001
            # 리포트에 문제가 있어도 요약본은 제공한다.
            self.say(f"리포트를 내보내지 못해 요약본을 제공합니다. {e or type(e).__name__}", "")
            found = None
        return found or (self.handouts.summary(lecture_id).read_bytes(), summary_name(lecture_id))

    def report(self, submission_id: str, course: str, lecture_id: LectureId) -> tuple[bytes, str] | None:
        row = find_row(self.responses, submission_id)
        if row is None or row.get("course") != course:
            return None
        persona = to_persona(row)
        if not persona.answered:
            return None
        report = find_report(persona, self.store, load_context(lecture_id))
        if report is None or report.held:
            return None
        return self.handouts.report(report).read_bytes(), file_name(REPORT_NAME, *persona.answered)
