"""파이프라인 리소스 생명주기 및 검색/페이지 프로바이더 회귀 테스트."""

import unittest
from types import SimpleNamespace
from unittest.mock import patch

from app.pipeline import Tools
from app.providers.pages import _is_safe_url
from app.providers.search import FallbackSearch, Hit, SearchError


class ClosableStub:
    def __init__(self, name: str = "stub") -> None:
        self.name = name
        self.closed = 0

    def close(self) -> None:
        self.closed += 1


class PipelineLifecycleTests(unittest.TestCase):
    def test_tools_close_preserves_shared_search_and_reader(self) -> None:
        llm = ClosableStub("llm")
        writer = ClosableStub("writer")
        verifier = ClosableStub("verifier")
        search = ClosableStub("search")
        reader = ClosableStub("reader")

        tools = Tools(
            store=SimpleNamespace(),
            llm=llm,
            writer=writer,
            verifier=verifier,
            search=search,
            reader=reader,
            overflowing=lambda *_: [],
        )
        tools.close()

        self.assertEqual(llm.closed, 1)
        self.assertEqual(writer.closed, 1)
        self.assertEqual(verifier.closed, 1)
        # 공유 search/reader는 리포트 단위 종료 시 닫히지 않아야 한다.
        self.assertEqual(search.closed, 0)
        self.assertEqual(reader.closed, 0)


class SearchProviderTests(unittest.TestCase):
    def test_fallback_search_recovers_after_cooldown_and_closes_children(self) -> None:
        class FlakyPrimary(ClosableStub):
            def __init__(self) -> None:
                super().__init__("Primary")
                self.fail = True
                self.calls = 0

            def search(self, query: str, since=None):
                self.calls += 1
                if self.fail:
                    raise SearchError("temporary outage")
                return [Hit("https://example.com", "Primary", "snippet")]

        class BackupProvider(ClosableStub):
            def __init__(self) -> None:
                super().__init__("Backup")
                self.calls = 0

            def search(self, query: str, since=None):
                self.calls += 1
                return [Hit("https://backup.example.com", "Backup", "snippet")]

        primary = FlakyPrimary()
        backup = BackupProvider()
        logs: list[str] = []
        search = FallbackSearch(primary, backup, log=logs.append, cooldown_seconds=0.05)

        first_hits = search.search("q1")
        self.assertEqual(first_hits[0].title, "Backup")
        self.assertEqual(search.name, "Backup")

        # 쿨다운 만료 후 첫 번째 검색이 복구되면 다시 Primary를 사용한다.
        primary.fail = False
        with patch("app.providers.search.time.monotonic", return_value=search._fallback_until + 0.01):
            recovered_hits = search.search("q2")
        self.assertEqual(recovered_hits[0].title, "Primary")
        self.assertEqual(search.name, "Primary")

        search.close()
        self.assertEqual(primary.closed, 1)
        self.assertEqual(backup.closed, 1)


class PageReaderSecurityTests(unittest.TestCase):
    def test_is_safe_url_blocks_private_and_metadata_hosts(self) -> None:
        for blocked in (
            "http://localhost/admin",
            "http://127.0.0.1:3000/api/health",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/internal",
            "http://192.168.1.10/",
            "file:///etc/passwd",
            "ftp://example.com/a",
        ):
            self.assertFalse(_is_safe_url(blocked), f"should block {blocked}")

        self.assertTrue(_is_safe_url("https://93.184.216.34/docs"))

    def test_is_safe_url_blocks_empty_dns_result(self) -> None:
        with patch("app.providers.pages.socket.getaddrinfo", return_value=[]):
            self.assertFalse(_is_safe_url("https://empty-dns.example/docs"))


if __name__ == "__main__":
    unittest.main()
