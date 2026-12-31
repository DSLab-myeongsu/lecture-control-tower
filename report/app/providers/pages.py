"""웹페이지의 본문을 읽는다."""

import ipaddress
import re
import socket
import ssl
from collections.abc import Callable
from urllib.parse import urlparse

import httpx
from lxml import etree, html

import truststore

MAX_BYTES = 3_000_000
SKIP = "//script|//style|//noscript|//nav|//header|//footer|//aside|//form|//iframe"
BLOCKS = {
    "p",
    "div",
    "li",
    "br",
    "tr",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "section",
    "article",
    "dd",
    "dt",
}
DATES = (
    "//meta[@property='article:published_time' or @name='article:published_time' or @itemprop='datePublished'"
    " or @name='pubdate' or @name='date' or @name='dc.date']/@content|//time/@datetime"
)
HEADERS = {
    "User-Agent": "Mozilla/5.0 (compatible; lecture-report/0.1)",
    "Accept": "text/html",
}


def parse(raw: bytes, encoding: str | None = None) -> html.HtmlElement:
    return html.document_fromstring(
        raw,
        parser=html.HTMLParser(
            encoding=encoding, remove_comments=True, remove_pis=True
        ),
    )


def _extract_text_from_tree(root: html.HtmlElement) -> str:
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


def page_text(raw: bytes, encoding: str | None = None) -> str:
    """머리글, 메뉴, 광고를 제외한 본문을 문단 단위로 추출한다."""
    if not raw.strip():
        return ""
    return _extract_text_from_tree(parse(raw, encoding))


def _is_safe_url(url: str) -> bool:
    if not url.startswith(("http://", "https://")):
        return False
    parsed = urlparse(url)
    host = (parsed.hostname or "").strip().lower()
    if not host or host in {"localhost", "localhost.localdomain"} or host.endswith(".local"):
        return False
    try:
        ip = ipaddress.ip_address(host)
        return ip.is_global
    except ValueError:
        pass
    try:
        infos = socket.getaddrinfo(
            host,
            parsed.port or (443 if parsed.scheme == "https" else 80),
            type=socket.SOCK_STREAM,
        )
    except OSError:
        return False
    if not infos:
        return False
    for info in infos:
        addr = info[4][0]
        try:
            if not ipaddress.ip_address(addr).is_global:
                return False
        except ValueError:
            return False
    return True


def _default_ssl_verify():
    return truststore.SSLContext(ssl.PROTOCOL_TLS_CLIENT)


def _verify_redirect_response(response: httpx.Response) -> None:
    if response.is_redirect:
        location = response.headers.get("location")
        if location:
            target = str(response.url.join(location))
            if not _is_safe_url(target):
                raise httpx.InvalidURL("Blocked unsafe redirect target")


class PageReader:
    def __init__(self, client: httpx.Client | None = None):
        self._owns_client = client is None
        self._client = client or httpx.Client(
            timeout=15,
            follow_redirects=True,
            headers=HEADERS,
            verify=_default_ssl_verify(),
            event_hooks={"response": [_verify_redirect_response]},
        )

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def read(self, url: str) -> str:
        """읽지 못한 페이지는 빈 문자열을 반환하여 근거에서 제외한다."""
        return self._load(url, page_text)

    @staticmethod
    def _extract_date(tree) -> str:
        for value in tree.xpath(DATES):
            if day := re.match(r"\s*(20\d\d)[-./]?(\d\d)[-./]?(\d\d)", value):
                return ".".join(str(int(n)) for n in day.groups())
        return ""

    def _extract_published(self, raw: bytes, encoding: str | None) -> str:
        return self._extract_date(parse(raw, encoding)) if raw.strip() else ""

    def published(self, url: str) -> str:
        """페이지에 표시된 작성일(예: 2026.11.3). 찾지 못하면 빈 문자열을 반환한다."""
        return self._load(url, self._extract_published)

    def _extract_text_and_published(self, raw: bytes, encoding: str | None) -> tuple[str, str]:
        if not raw.strip():
            return "", ""
        tree = parse(raw, encoding)
        return _extract_text_from_tree(tree), self._extract_date(tree)

    def read_with_published(self, url: str) -> tuple[str, str]:
        """단일 요청으로 본문과 페이지 작성일을 함께 추출한다."""
        result = self._load(url, self._extract_text_and_published)
        return result if isinstance(result, tuple) else ("", "")

    def _load(self, url: str, use: Callable[[bytes, str | None], object]) -> object:
        if not _is_safe_url(url):
            return ""
        try:
            with self._client.stream("GET", url) as response:
                if not _is_safe_url(str(response.url)):
                    return ""
                if response.status_code != 200:
                    return ""
                if "html" not in response.headers.get("content-type", "").lower():
                    return ""
                buf = bytearray()
                for chunk in response.iter_bytes():
                    buf.extend(chunk)
                    if len(buf) > MAX_BYTES:
                        break
                return use(bytes(buf), response.charset_encoding)
        except (
            httpx.HTTPError,
            httpx.InvalidURL,
            etree.LxmlError,
            LookupError,
            ValueError,
        ):
            return ""
