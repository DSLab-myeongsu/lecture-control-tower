"""Tavily로 웹을 검색하고, 한도 초과나 접속 실패 시 무료 검색(ddgs)으로 전환한다.

다른 검색 서비스는 name과 search를 가진 클래스를 만들어 search_from_env에 추가한다.
"""

import os
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from typing import Protocol

import httpx
from ddgs import DDGS
from ddgs.exceptions import DDGSException

from app.settings import where

MAX_RESULTS = 8


class SearchError(RuntimeError):
    """검색에 실패한 경우의 오류. 다른 검색으로 전환하거나 조사를 중단한다."""


class SearchKeyError(SearchError):
    """키가 없거나 잘못된 경우의 오류. 설정을 수정해야 하므로 다른 검색으로 전환하지 않는다."""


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

    def __init__(self, api_key: str, client: httpx.Client | None = None):
        self._key = api_key
        self._client = client or httpx.Client(timeout=60)

    @classmethod
    def from_env(cls) -> "TavilySearch":
        key = os.environ.get("TAVILY_API_KEY", "").strip()
        if not key:
            raise SearchKeyError(f"Tavily 키가 없습니다. {where('TAVILY_API_KEY')}에 키를 넣으세요.")
        return cls(key)

    def search(self, query: str, since: date | None = None) -> list[Hit]:
        body = {
            "query": query,
            "search_depth": "basic",
            "max_results": MAX_RESULTS,
            "include_raw_content": "text",
        }
        if since:
            body["start_date"] = since.isoformat()
        for wait in (*self.WAITS, None):
            try:
                response = self._client.post(
                    self.URL, json=body, headers={"Authorization": f"Bearer {self._key}"}
                )
            except httpx.HTTPError as e:
                raise SearchError(f"Tavily에 연결하지 못했습니다: {e}") from e
            if response.status_code != 429 or wait is None:
                break
            time.sleep(wait)
        if response.status_code == 401:
            raise SearchKeyError(f"Tavily 키가 맞지 않습니다. {where('TAVILY_API_KEY')}를 확인하세요.")
        if response.status_code != 200:
            raise SearchError(f"Tavily 오류 {response.status_code}: {response.text[:200]}")
        return [
            Hit(r["url"], r.get("title") or r["url"], r.get("content") or "", r.get("raw_content") or "")
            for r in response.json().get("results", [])
        ]


class DdgsSearch:
    name = "ddgs"
    BACKENDS = "duckduckgo,yahoo,brave,startpage,mojeek"
    # 검색 간격(초)
    PAUSE = 1.5
    # 실패했을 때의 재시도 대기 시간(초)
    WAITS = (3, 10)

    def __init__(self, client: DDGS | None = None):
        self._client = client or DDGS(timeout=15)
        # 동시에 검색하면 차단될 수 있으므로 하나씩 처리한다.
        self._lock = threading.Lock()

    @staticmethod
    def _limit(since: date | None) -> str | None:
        """ddgs가 지원하는 최근 하루, 한 주, 한 달, 한 해로만 제한하고, 더 긴 기간은 제한하지 않는다."""
        days = (date.today() - since).days if since else 9999
        return next((name for limit, name in ((7, "w"), (31, "m"), (366, "y")) if days <= limit), None)

    def search(self, query: str, since: date | None = None) -> list[Hit]:
        with self._lock:
            return self._search(query, since)

    def _search(self, query: str, since: date | None) -> list[Hit]:
        for wait in (*self.WAITS, None):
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
                    raise SearchError(f"무료 검색에 {len(self.WAITS) + 1}번 실패했습니다: {e}") from e
                time.sleep(wait)
        time.sleep(self.PAUSE)
        return [Hit(r["href"], r.get("title") or r["href"], r.get("body") or "") for r in rows]


class FallbackSearch:
    """첫 번째 검색이 실패하면 실행이 끝날 때까지 두 번째 검색을 사용한다."""

    def __init__(
        self, first: SearchProvider, second: SearchProvider, log: Callable[[str], None] = print
    ):
        self._current, self._second, self._log = first, second, log
        self._lock = threading.Lock()

    @property
    def name(self) -> str:
        return self._current.name

    def search(self, query: str, since: date | None = None) -> list[Hit]:
        # 검색하는 동안 다른 작업에서 이미 전환했을 수 있다.
        used = self._current
        try:
            return used.search(query, since)
        except SearchKeyError:
            raise
        except SearchError as e:
            if used is self._second:
                raise
            with self._lock:
                if self._current is used:
                    self._log(f"  {e}\n  {self._second.name} 검색으로 넘어갑니다.")
                    self._current = self._second
            return self._second.search(query, since)


def search_from_env(log: Callable[[str], None] = print) -> SearchProvider:
    return FallbackSearch(TavilySearch.from_env(), DdgsSearch(), log)
