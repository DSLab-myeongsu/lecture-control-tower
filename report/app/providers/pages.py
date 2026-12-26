"""웹페이지의 본문을 읽는다."""

import re
from collections.abc import Callable

import httpx
from lxml import etree, html

MAX_BYTES = 3_000_000
SKIP = "//script|//style|//noscript|//nav|//header|//footer|//aside|//form|//iframe"
BLOCKS = {"p", "div", "li", "br", "tr", "h1", "h2", "h3", "h4", "h5", "section", "article", "dd", "dt"}
DATES = (
    "//meta[@property='article:published_time' or @name='article:published_time' or @itemprop='datePublished'"
    " or @name='pubdate' or @name='date' or @name='dc.date']/@content|//time/@datetime"
)
HEADERS = {"User-Agent": "Mozilla/5.0 (compatible; lecture-report/0.1)", "Accept": "text/html"}


def parse(raw: bytes, encoding: str | None = None) -> html.HtmlElement:
    return html.document_fromstring(
        raw, parser=html.HTMLParser(encoding=encoding, remove_comments=True, remove_pis=True)
    )


def page_text(raw: bytes, encoding: str | None = None) -> str:
    """머리글, 메뉴, 광고를 제외한 본문을 문단 단위로 추출한다."""
    if not raw.strip():
        return ""
    root = parse(raw, encoding)
    for node in root.xpath(SKIP):
        node.drop_tree()
    # 기사 본문이 별도로 표시되어 있으면 해당 부분만 읽는다.
    mains = sorted(root.xpath("//article|//main"), key=lambda n: len(n.text_content()))
    if mains and len(mains[-1].text_content().strip()) >= 500:
        root = mains[-1]
    for node in root.iter(*BLOCKS):
        node.tail = "\n" + (node.tail or "")
    lines = (" ".join(line.split()) for line in root.text_content().splitlines())
    return "\n".join(line for line in lines if line)


class PageReader:
    def __init__(self, client: httpx.Client | None = None):
        self._client = client or httpx.Client(timeout=15, follow_redirects=True, headers=HEADERS)

    def read(self, url: str) -> str:
        """읽지 못한 페이지는 빈 문자열을 반환하여 근거에서 제외한다."""
        return self._load(url, page_text)

    def published(self, url: str) -> str:
        """페이지에 표시된 작성일(예: 2026.11.3). 찾지 못하면 빈 문자열을 반환한다."""

        def find(raw: bytes, encoding: str | None) -> str:
            for value in parse(raw, encoding).xpath(DATES) if raw.strip() else []:
                if day := re.match(r"\s*(20\d\d)[-./]?(\d\d)[-./]?(\d\d)", value):
                    return ".".join(str(int(n)) for n in day.groups())
            return ""

        return self._load(url, find)

    def _load(self, url: str, use: Callable[[bytes, str | None], str]) -> str:
        if not url.startswith(("http://", "https://")):
            return ""
        try:
            with self._client.stream("GET", url) as response:
                if response.status_code != 200:
                    return ""
                if "html" not in response.headers.get("content-type", ""):
                    return ""
                raw = b""
                for chunk in response.iter_bytes():
                    raw += chunk
                    if len(raw) > MAX_BYTES:
                        break
                return use(raw, response.charset_encoding)
        except (httpx.HTTPError, httpx.InvalidURL, etree.LxmlError, LookupError, ValueError):
            return ""
