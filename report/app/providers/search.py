"""Tavily로 웹을 검색하고, 한도 초과나 접속 실패 시 무료 검색(ddgs)으로 전환한다.

다른 검색 서비스는 name과 search를 가진 클래스를 만들어 search_from_env에 추가한다.
"""

import os
import random
import ssl
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from typing import Protocol

import httpx
import truststore
from app.settings import where
from ddgs import DDGS
from ddgs.exceptions import DDGSException

MAX_RESULTS = 8


class SearchError(RuntimeError):
    """검색에 실패한 경우의 오류. 다른 검색으로 전환하거나 조사를 중단한다."""


class SearchKeyError(SearchError):
    """키가 없거나 잘못된 경우의 오류. 설정을 수정해야 하므로 다른 검색으로 전환하지 않는다."""


def _sleep_or_stop(seconds: float, stopping: threading.Event | None) -> None:
    if stopping is None:
        time.sleep(seconds)
        return
    if stopping.is_set() or (seconds > 0 and stopping.wait(seconds)):
        raise SearchError("종료 요청으로 검색을 중단했습니다.")


@dataclass(frozen=True)
class Hit:
    url: str
    title: str
    snippet: str
    # 검색 서비스가 제공한 본문. 없으면 페이지를 직접 읽는다.
    text: str = ""


class SearchProvider(Protocol):
    name: str

    def search(self, query: str, since: date | None = None) -> list[Hit]:
        """since 이후의 자료를 검색한다. 날짜를 알 수 없는 자료가 포함될 수 있다."""
        ...


class TavilySearch:
    """기본 검색은 1회에 1크레딧을 사용하며 본문을 함께 받는다."""

    name = "Tavily"
    URL = "https://api.tavily.com/search"
    # 요청 한도를 초과했을 때의 재시도 대기 시간(초)
    WAITS = (2, 5, 10, 20)

    def __init__(
        self,
        api_key: str,
        client: httpx.Client | None = None,
        stopping: threading.Event | None = None,
    ):
        self._key = api_key
        self._owns_client = client is None
        self._stopping = stopping

        # 운영체제의 신뢰할 수 있는 인증서를 사용한다.
        self._client = client or httpx.Client(
            timeout=60,
            verify=truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT),
        )

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    @classmethod
    def from_env(cls, stopping: threading.Event | None = None) -> "TavilySearch":
        key = os.environ.get("TAVILY_API_KEY", "").strip()
        if not key:
            raise SearchKeyError(
                f"Tavily 키가 없습니다. {where('TAVILY_API_KEY')}에 키를 넣으세요."
            )
        return cls(key, stopping=stopping)

    def search(self, query: str, since: date | None = None) -> list[Hit]:
        body = {
            "query": query,
            "search_depth": "basic",
            "max_results": MAX_RESULTS,
            "include_raw_content": "text",
        }
        if since:
            body["start_date"] = since.isoformat()
        response = None
        for wait in (*self.WAITS, None):
            if self._stopping is not None and self._stopping.is_set():
                raise SearchError("종료 요청으로 검색을 중단했습니다.")
            try:
                response = self._client.post(
                    self.URL,
                    json=body,
                    headers={"Authorization": f"Bearer {self._key}"},
                )
            except httpx.HTTPError as e:
                if wait is None:
                    raise SearchError(f"Tavily에 연결하지 못했습니다: {e}") from e
                _sleep_or_stop(wait * random.uniform(0.75, 1.25), self._stopping)
                continue
            if response.status_code not in (429, 500, 502, 503, 504) or wait is None:
                break
            retry_after = 0.0
            if response.status_code == 429:
                header = response.headers.get("retry-after", "").strip()
                try:
                    retry_after = min(30.0, max(0.0, float(header))) if header else 0.0
                except ValueError:
                    retry_after = 0.0
            _sleep_or_stop(max(wait * random.uniform(0.75, 1.25), retry_after), self._stopping)
        if response.status_code in (401, 403):
            raise SearchKeyError(
                f"Tavily 키 또는 권한이 맞지 않습니다. {where('TAVILY_API_KEY')}를 확인하세요."
            )
        if response.status_code != 200:
            raise SearchError(
                f"Tavily 오류 {response.status_code}: {response.text[:200]}"
            )
        try:
            payload = response.json()
            results = payload.get("results", []) if isinstance(payload, dict) else []
            return [
                Hit(
                    r["url"],
                    r.get("title") or r["url"],
                    r.get("content") or "",
                    r.get("raw_content") or "",
                )
                for r in results
                if isinstance(r, dict) and r.get("url")
            ]
        except (ValueError, KeyError, TypeError, AttributeError) as e:
            raise SearchError(f"Tavily 응답을 해석할 수 없습니다: {e}") from e


class _DdgsClient(Protocol):
    def text(
        self,
        query: str,
        *,
        region: str,
        timelimit: str | None,
        max_results: int,
        backend: str,
    ) -> list[dict[str, str]]: ...


class DdgsSearch:
    name = "ddgs"
    BACKENDS = "duckduckgo,yahoo,brave,startpage,mojeek"
    # 검색 간격(초)
    PAUSE = 1.5
    # 실패했을 때의 재시도 대기 시간(초)
    WAITS = (3, 10)

    def __init__(
        self,
        client: _DdgsClient | None = None,
        stopping: threading.Event | None = None,
    ):
        self._owns_client = client is None
        self._client = client or DDGS(timeout=15)
        self._stopping = stopping
        # 동시에 검색하면 차단될 수 있으므로 하나씩 처리한다.
        self._lock = threading.Lock()

    def close(self) -> None:
        if self._owns_client:
            closer = getattr(self._client, "close", None)
            if callable(closer):
                closer()

    @staticmethod
    def _limit(since: date | None) -> str | None:
        """ddgs가 지원하는 최근 하루, 한 주, 한 달, 한 해로만 제한하고, 더 긴 기간은 제한하지 않는다."""
        days = (date.today() - since).days if since else 9999
        return next(
            (
                name
                for limit, name in ((7, "w"), (31, "m"), (366, "y"))
                if days <= limit
            ),
            None,
        )

    def search(self, query: str, since: date | None = None) -> list[Hit]:
        with self._lock:
            return self._search(query, since)

    def _search(self, query: str, since: date | None) -> list[Hit]:
        for wait in (*self.WAITS, None):
            if self._stopping is not None and self._stopping.is_set():
                raise SearchError("종료 요청으로 검색을 중단했습니다.")
            try:
                rows = self._client.text(
                    query,
                    region="kr-kr",
                    timelimit=self._limit(since),
                    max_results=MAX_RESULTS,
                    backend=self.BACKENDS,
                )
                break
            except DDGSException as e:
                # 검색 결과가 없는 경우는 실패로 처리하지 않는다.
                if "No results found" in str(e):
                    rows = []
                    break
                if wait is None:
                    raise SearchError(
                        f"무료 검색에 {len(self.WAITS) + 1}번 실패했습니다: {e}"
                    ) from e
                _sleep_or_stop(wait, self._stopping)
        _sleep_or_stop(self.PAUSE, self._stopping)
        try:
            return [
                Hit(r["href"], r.get("title") or r["href"], r.get("body") or "")
                for r in rows
                if isinstance(r, dict) and r.get("href")
            ]
        except (KeyError, TypeError, AttributeError) as e:
            raise SearchError(f"무료 검색 응답을 해석할 수 없습니다: {e}") from e


class FallbackSearch:
    """첫 번째 검색이 실패하면 일정 시간 동안 두 번째 검색으로 우회한 뒤 복구를 시도한다."""

    COOLDOWN_SECONDS = 300.0

    def __init__(
        self,
        first: SearchProvider,
        second: SearchProvider,
        log: Callable[[str], None] = print,
        cooldown_seconds: float = COOLDOWN_SECONDS,
        stopping: threading.Event | None = None,
    ):
        self._first = first
        self._current, self._second, self._log = first, second, log
        self._cooldown_seconds = cooldown_seconds
        self._stopping = stopping
        self._fallback_until = 0.0
        self._lock = threading.Lock()

    @property
    def name(self) -> str:
        return self._current.name

    def close(self) -> None:
        for provider in (self._first, self._second):
            closer = getattr(provider, "close", None)
            if callable(closer):
                closer()

    def search(self, query: str, since: date | None = None) -> list[Hit]:
        with self._lock:
            if self._current is self._second and time.monotonic() >= self._fallback_until:
                self._current = self._first
            used = self._current
        try:
            return used.search(query, since)
        except SearchKeyError:
            raise
        except SearchError as e:
            if used is self._second or (self._stopping is not None and self._stopping.is_set()):
                raise
            with self._lock:
                if self._current is used:
                    self._log(f"  {e}\n  {self._second.name} 검색으로 넘어갑니다.")
                    self._current = self._second
                    self._fallback_until = time.monotonic() + self._cooldown_seconds
            return self._second.search(query, since)


def search_from_env(
    log: Callable[[str], None] = print,
    stopping: threading.Event | None = None,
) -> SearchProvider:
    return FallbackSearch(
        TavilySearch.from_env(stopping=stopping),
        DdgsSearch(stopping=stopping),
        log,
        stopping=stopping,
    )
