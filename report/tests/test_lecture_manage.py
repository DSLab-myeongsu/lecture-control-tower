import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from app.lecture.manage import LectureDesk


class LectureManagePruneTest(unittest.TestCase):
    def test_prune_stopped_drafts_keeps_ready_and_confirm_and_notifies_on_prune(self):
        with tempfile.TemporaryDirectory() as tmp:
            work_root = Path(tmp)
            events: list[tuple[str, str, dict]] = []
            desk = LectureDesk(
                folder=work_root,
                store=Mock(),
                make_llm=Mock(),
                fits=Mock(),
                on_change=lambda topic, kind, **payload: events.append((topic, kind, payload)),
            )

            # 1) 중단 방치된 작업 폴더 (ready/confirm 아님) -> 삭제 대상
            abandoned = work_root / "agent"
            abandoned.mkdir(parents=True)
            old_pdf = abandoned / "new.pdf"
            old_pdf.write_bytes(b"%PDF-1.4")

            # 2) 승인 대기 초안(ready) -> 보존 대상
            ready_dir = work_root / "chatgpt"
            ready_dir.mkdir(parents=True)
            ready_draft = ready_dir / "draft.json"
            ready_draft.write_text("{}", encoding="utf-8")

            # 3) 비교 확인 대기(confirm) -> 보존 대상
            confirm_dir = work_root / "data"
            confirm_dir.mkdir(parents=True)
            confirm_file = confirm_dir / "confirm.json"
            confirm_file.write_text("{}", encoding="utf-8")

            old_time = time.time() - 3600 * 24 * 30
            for path in (abandoned, old_pdf, ready_dir, ready_draft, confirm_dir, confirm_file):
                os.utime(path, (old_time, old_time))

            with patch.object(
                desk,
                "state",
                side_effect=lambda lid: {"agent": "stopped", "chatgpt": "ready", "data": "confirm"}[lid],
            ):
                removed = desk.prune_stopped_drafts(max_age_seconds=3600 * 24 * 14)

            self.assertEqual(removed, 1)
            self.assertFalse(abandoned.exists())
            self.assertTrue(ready_dir.exists())
            self.assertTrue(confirm_dir.exists())
            self.assertEqual(events, [("lectures", "updated", {"lectureId": "agent"})])


if __name__ == "__main__":
    unittest.main()
