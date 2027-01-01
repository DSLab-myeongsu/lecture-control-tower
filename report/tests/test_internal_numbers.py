import re
import unittest

from app.report.render import without_ids
from app.report.write import id_pattern, sentences
from app.schemas import Case


class InternalNumberTest(unittest.TestCase):
    ids = id_pattern(["C21", "C25", "P02", "E003"])

    def test_replaces_numbers_only_in_sentences(self) -> None:
        for text, expected in {
            "살피는 점은 C25의 문의 확인과 이어집니다.": "살피는 점은 강의의 문의 확인과 이어집니다.",
            "C21은 답의 근거를 적는 방법입니다.": "강의는 답의 근거를 적는 방법입니다.",
            "근거를 적습니다(C21, C25).": "근거를 적습니다.",
            "개념 C25와 P02로 이어집니다.": "강의와 강의로 이어집니다.",
            "AC25와 C250은 제품 이름입니다.": "AC25와 C250은 제품 이름입니다.",
            "[[지난 매출]]을 붙여 넣습니다.": "[[지난 매출]]을 붙여 넣습니다.",
        }.items():
            self.assertEqual(without_ids(text, self.ids), expected)
        kept = {"concept_id": "C25", "concept_ids": ["C21"], "lecture_step": 1}
        self.assertEqual(without_ids(kept, self.ids), kept)

    def test_checks_text_but_not_number_fields(self) -> None:
        section = {"steps": [{"concept_ids": ["C25"], "how": "C25를 씁니다.", "tip_concept_id": "C21"}]}
        found = [s for s in sentences(section) if re.search(self.ids, s)]
        self.assertEqual(found, ["C25를 씁니다."])

    def test_reads_reports_stored_with_the_removed_sentence(self) -> None:
        case = Case.model_validate(
            {"organization": "회사", "body": "내용", "lesson": "C25와 이어집니다.", "evidence_id": "E003"}
        )
        self.assertNotIn("lesson", case.model_dump())
        self.assertNotIn("lesson", Case.model_json_schema()["properties"])
