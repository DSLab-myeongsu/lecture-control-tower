import tempfile
import unittest
from unittest.mock import patch

from lecture import Lecture


class SurveyUrlTest(unittest.TestCase):
    def make_lecture(self, classroom, survey):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        with patch.dict("os.environ", {"LCT_SURVEY_URL": survey}):
            return Lecture(classroom, directory.name)

    def test_local_survey_requires_login_and_uses_assigned_seat(self):
        lecture = self.make_lecture("http://127.0.0.1:3000", "")
        self.assertIsNone(lecture.survey_url())
        lecture.token, lecture.number = "test-session", 12
        self.assertEqual(lecture.survey_url(), "http://127.0.0.1:8100/survey?seat=12")

    def test_course_url_overrides_any_preconfigured_seat(self):
        lecture = self.make_lecture(
            "https://classroom.example",
            "https://surveys.example/course/survey?cohort=demo&seat=4",
        )
        lecture.token, lecture.number = "test-session", 12
        self.assertEqual(
            lecture.survey_url(),
            "https://surveys.example/course/survey?cohort=demo&seat=12",
        )

    def test_public_http_survey_is_not_opened(self):
        lecture = self.make_lecture(
            "https://classroom.example", "http://surveys.example/survey"
        )
        lecture.token, lecture.number = "test-session", 12
        self.assertIsNone(lecture.survey_url())
