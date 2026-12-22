import tempfile
import unittest
from html.parser import HTMLParser
from pathlib import Path
from threading import Thread
from urllib.request import urlopen

from app import COURSES, SurveyServer, initialize_database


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
            initialize_database(database)
            with SurveyServer(("127.0.0.1", 0), database, course=COURSES[0]) as server:
                runner = Thread(target=server.serve_forever)
                runner.start()
                try:
                    for query, expected in [
                        ("", ""),
                        ("?seat=12", "12"),
                        ("?seat=12&seat=13", ""),
                        ("?seat=%3Cscript%3E", ""),
                    ]:
                        with self.subTest(query=query):
                            url = f"http://127.0.0.1:{server.server_port}/survey{query}"
                            with urlopen(url, timeout=5) as response:
                                form = SeatInput()
                                form.feed(response.read().decode("utf8"))
                            self.assertEqual(form.value, expected)
                finally:
                    server.shutdown()
                    runner.join()
