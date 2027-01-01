import json
import tempfile
import unittest
from pathlib import Path

from app.download import Downloads
from app.intake import survey_files


def _row(number: str, seat: str, area: str = "online", run: str = "run-1") -> dict:
    return {
        "course": "ai-agents",
        "submissionId": number,
        "runId": run,
        "answers": {"seat": seat, "seat_area": area},
    }


class OnlineAnswerTest(unittest.TestCase):
    def _find(self, rows: list[dict], evaluation: dict) -> dict | None:
        with tempfile.TemporaryDirectory() as tmp:
            database = Path(tmp) / "survey.jsonl"
            survey_files(database)[0].write_text(
                "".join(json.dumps(row) + "\n" for row in rows),
                encoding="utf-8",
            )
            return Downloads(database, None, None, 1, print).online_answer(evaluation)

    def test_finds_the_only_answer_with_the_same_four_digits(self) -> None:
        rows = [
            _row("a", "0012"),
            _row("b", "0012", area="onsite"),
            _row("c", "0012", run="run-0"),
            _row("d", "9999"),
        ]
        self.assertEqual(self._find(rows, _row("e", "0012"))["submissionId"], "a")
        self.assertIsNone(self._find(rows, _row("e", "0012", area="onsite")))
        self.assertIsNone(self._find(rows, _row("e", "1234")))

    def test_ignores_digits_used_by_two_learners(self) -> None:
        rows = [_row("a", "0012"), _row("b", "0012")]
        self.assertIsNone(self._find(rows, _row("e", "0012")))
