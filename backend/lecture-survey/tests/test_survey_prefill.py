import base64
import tempfile
import unittest
from html.parser import HTMLParser
from pathlib import Path

from survey.handler import handle
from survey.questions import COURSES


class SeatInput(HTMLParser):
    value = None

    def handle_starttag(self, tag, attributes):
        fields = dict(attributes)
        if tag == "input" and fields.get("name") == "seat":
            self.value = fields.get("value")


class SurveyPrefillTest(unittest.TestCase):
    def test_only_one_valid_seat_prefills_the_form(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / "responses.sqlite3"
            for query, expected in [
                ("", ""),
                ("?seat=12", "12"),
                ("?seat=12&seat=13", ""),
                ("?seat=%3Cscript%3E", ""),
            ]:
                with self.subTest(query=query):
                    result = handle(
                        {
                            "database": str(database),
                            "course": COURSES[0].slug,
                            "prefix": "/surveys/" + COURSES[0].slug,
                            "path": "/survey" + query,
                            "method": "GET",
                            "headers": {},
                            "body": "",
                        }
                    )
                    form = SeatInput()
                    form.feed(base64.b64decode(result["body"]).decode("utf8"))
                    self.assertEqual(form.value, expected)
