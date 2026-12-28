import json
import os
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

from app.intake import KOREA, read_intake, survey_files
from app.questions import EXPERIENCES, LECTURES, courses


def _sample_row(submission_id: str, seat: str, submitted_at: str, survey_round: int = 1) -> dict:
    course_name = next(iter(LECTURES))
    lecture_id = LECTURES[course_name]
    course = courses()[lecture_id]
    answers = {
        "seat": seat,
        "industry": course.industries[0],
        "job": "백엔드 개발자",
    }
    for key, options in zip(EXPERIENCES, course.experiences, strict=True):
        answers[key] = options[0]
    return {
        "course": course_name,
        "submissionId": submission_id,
        "submittedAt": submitted_at,
        "surveyRound": survey_round,
        "answers": answers,
    }


class IntakeCacheTest(unittest.TestCase):
    def test_caches_unchanged_files_and_invalidates_on_response_or_meta_change(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "survey.jsonl"
            responses_path, meta_path = survey_files(db_path)
            now = datetime(2026, 12, 27, 12, 0, tzinfo=KOREA)
            course_name = next(iter(LECTURES))

            row1 = _sample_row("sub-1", "A1", "2026-12-27T10:00:00+09:00", survey_round=1)
            responses_path.write_text(json.dumps(row1, ensure_ascii=False) + "\n", encoding="utf-8")
            meta_path.write_text(
                json.dumps({"surveyRounds": {course_name: 1}}, ensure_ascii=False),
                encoding="utf-8",
            )

            first = read_intake(db_path, days=1, now=now)
            self.assertEqual([item.label for item in first.answers], ["좌석 A1"])

            # 반환된 리스트를 변경해도 캐시가 오염되지 않아야 한다.
            first.answers.clear()

            with mock.patch("app.intake.json.loads", side_effect=AssertionError("should hit cache")):
                second = read_intake(db_path, days=1, now=now)
            self.assertEqual([item.label for item in second.answers], ["좌석 A1"])

            # 응답 파일에 새 줄이 추가되면 캐시가 무효화된다.
            row2 = _sample_row("sub-2", "A2", "2026-12-27T11:00:00+09:00", survey_round=1)
            with responses_path.open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(row2, ensure_ascii=False) + "\n")
            third = read_intake(db_path, days=1, now=now)
            self.assertEqual([item.label for item in third.answers], ["좌석 A1", "좌석 A2"])

            # meta.json 회차가 변경되면 캐시가 무효화된다.
            meta_path.write_text(
                json.dumps({"surveyRounds": {course_name: 2}}, ensure_ascii=False),
                encoding="utf-8",
            )
            os.utime(meta_path, ns=(meta_path.stat().st_atime_ns, meta_path.stat().st_mtime_ns + 1_000_000))
            fourth = read_intake(db_path, days=1, now=now)
            self.assertEqual(fourth.answers, [])

    def test_cache_keys_isolate_different_dates(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "survey.jsonl"
            responses_path, _ = survey_files(db_path)
            row = _sample_row("sub-1", "B1", "2026-12-26T10:00:00+09:00", survey_round=1)
            responses_path.write_text(json.dumps(row, ensure_ascii=False) + "\n", encoding="utf-8")

            day1 = read_intake(db_path, days=1, now=datetime(2026, 12, 26, 12, 0, tzinfo=KOREA))
            day2 = read_intake(db_path, days=1, now=datetime(2026, 12, 27, 12, 0, tzinfo=KOREA))
            self.assertEqual([item.label for item in day1.answers], ["좌석 B1"])
            self.assertEqual(day2.answers, [])


if __name__ == "__main__":
    unittest.main()
