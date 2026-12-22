import base64
import tempfile
import unittest
from pathlib import Path

from survey.handler import handle
from survey.questions import COURSES


class PresentationTest(unittest.TestCase):
    def test_existing_routes_and_styles(self):
        with tempfile.TemporaryDirectory() as directory:
            for course, path, expected_status, marker in [
                (COURSES[0].slug, "/", 200, "landing-hero"),
                (COURSES[0].slug, "/survey", 200, "submission_id"),
                (COURSES[0].slug, "/styles.css", 200, ".landing-hero"),
                (None, "/admin", 200, "site-header"),
                (None, "/admin/seats", 200, "site-header"),
                (None, "/styles.css", 200, ".result-card"),
                (COURSES[0].slug, "/missing", 404, "message-panel"),
            ]:
                with self.subTest(course=course, path=path):
                    result = handle(
                        {
                            "database": str(Path(directory) / "responses.sqlite3"),
                            "course": course,
                            "prefix": "/survey-admin"
                            if course is None
                            else f"/surveys/{course}",
                            "path": path,
                            "method": "GET",
                            "headers": {},
                            "body": "",
                        }
                    )
                    self.assertEqual(result["status"], expected_status)
                    self.assertIn(
                        marker, base64.b64decode(result["body"]).decode("utf-8")
                    )
