"""강의 자료 PDF를 읽고 이전 강의 자료와 쪽별로 비교한다. 모델은 사용하지 않는다."""

import io
import logging
import re
import threading
from collections import Counter
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path

import pdfplumber
import pypdfium2
from PIL import Image, ImageChops

from app.schemas import DeckDiff, PageRange

# 쪽마다 반복되는 글꼴 정보 경고를 출력하지 않는다.
logging.getLogger("pdfminer").setLevel(logging.ERROR)
# pypdfium2는 여러 스레드에서 동시에 사용할 수 없다.
PDFIUM = threading.Lock()
# 같은 쪽을 찾을 때 비교하는 축소 그림의 크기
THUMB = (32, 18)
# 그림의 변경 여부를 비교할 때의 폭
COMPARE_WIDTH = 960
# 강의 이름과 안내 문구가 있는 아래쪽은 비교하지 않는다.
FOOTER = 0.92
# 다시 저장하면서 생기는 작은 색 차이는 무시한다.
PIXEL_GAP = 48
# 그림이 바뀐 것으로 판단하는 최소 픽셀 수
MIN_PIXELS = 30
# 이 비율보다 많은 쪽에 나오는 줄은 머리글로 보고 제외한다.
COMMON_LINE = 0.3
# 같은 쪽을 수정한 것으로 판단하는 최소 유사도
MIN_PAIR = 0.5
# 순서가 바뀐 쪽은 거의 동일할 때만 같은 쪽으로 판단한다.
MOVED = 0.95


class DeckError(RuntimeError):
    """강의 자료를 읽을 수 없는 경우의 오류"""


@dataclass(frozen=True)
class Deck:
    path: Path
    # 화면 캡처 안의 글자는 포함하지 않는다.
    texts: dict[int, str]
    thumbs: dict[int, bytes]

    @property
    def page_count(self) -> int:
        return len(self.texts)


def squeeze(text: str) -> str:
    return re.sub(r"\s", "", text)


def open_pdf(path: Path) -> pypdfium2.PdfDocument:
    try:
        return pypdfium2.PdfDocument(path)
    except pypdfium2.PdfiumError as e:
        raise DeckError("PDF를 열지 못했습니다. 암호가 걸려 있거나 깨진 파일인지 확인해 주세요.") from e


def draw(document: pypdfium2.PdfDocument, page: int, width: int) -> Image.Image:
    sheet = document[page - 1]
    try:
        return sheet.render(scale=width / sheet.get_width()).to_pil().convert("RGB")
    finally:
        sheet.close()


def pictures(path: Path, pages: Iterable[int], width: int) -> dict[int, bytes]:
    made = {}
    with PDFIUM:
        document = open_pdf(path)
        try:
            for page in pages:
                out = io.BytesIO()
                draw(document, page, width).save(out, "JPEG", quality=70)
                made[page] = out.getvalue()
        finally:
            document.close()
    return made


_render_page_lock = threading.Lock()
_render_page_cache: dict[tuple[str, int, int, int, int], bytes | None] = {}
_MAX_RENDER_PAGE_CACHE = 64


def render_page(path: Path, page: int, width: int) -> bytes | None:
    try:
        stat = path.stat()
        cache_key = (str(path), stat.st_mtime_ns, stat.st_size, page, width)
    except OSError:
        cache_key = None
    if cache_key is not None:
        with _render_page_lock:
            if cache_key in _render_page_cache:
                return _render_page_cache[cache_key]
    with PDFIUM:
        document = open_pdf(path)
        try:
            if not (1 <= page <= len(document)):
                rendered = None
            else:
                out = io.BytesIO()
                draw(document, page, width).save(out, "JPEG", quality=70)
                rendered = out.getvalue()
        finally:
            document.close()
    if cache_key is not None:
        with _render_page_lock:
            if len(_render_page_cache) >= _MAX_RENDER_PAGE_CACHE:
                _render_page_cache.pop(next(iter(_render_page_cache)))
            _render_page_cache[cache_key] = rendered
    return rendered


def page_total(path: Path) -> int:
    with PDFIUM:
        document = open_pdf(path)
        try:
            return len(document)
        finally:
            document.close()


def without_common_lines(texts: list[str]) -> list[str]:
    """쪽마다 반복되는 강의 이름을 제외한다. 띄어쓰기가 달라도 같은 줄로 본다."""
    if len(texts) < 10:
        return [t.strip() for t in texts]
    counts = Counter(line for text in texts for line in {squeeze(x) for x in text.splitlines()})
    common = {line for line, count in counts.items() if count > len(texts) * COMMON_LINE}
    return ["\n".join(x for x in text.splitlines() if squeeze(x) not in common).strip() for text in texts]


def read_deck(path: Path, check: Callable[[], None] = lambda: None) -> Deck:
    """중단해야 하는 경우 쪽마다 호출하는 check에서 오류를 발생시킨다."""
    thumbs = {}
    with PDFIUM:
        document = open_pdf(path)
        total_pages = len(document)
    try:
        for page in range(1, total_pages + 1):
            check()
            with PDFIUM:
                rendered = draw(document, page, 320)
            thumbs[page] = rendered.convert("L").resize(THUMB, Image.Resampling.BOX).tobytes()
    finally:
        with PDFIUM:
            document.close()
    texts = []
    with pdfplumber.open(path) as pdf:
        for sheet in pdf.pages:
            check()
            texts.append(sheet.extract_text(x_tolerance=1.5) or "")
            # 메모리가 누적되지 않도록 쪽마다 해제한다.
            sheet.close()
    if not texts:
        raise DeckError("쪽이 없는 PDF입니다.")
    return Deck(path, dict(enumerate(without_common_lines(texts), 1)), thumbs)


def pieces(text: str) -> frozenset[str]:
    text = squeeze(text)
    return frozenset(text[i : i + 3] for i in range(max(len(text) - 2, 1))) if text else frozenset()


def likeness(old: tuple[frozenset, bytes], new: tuple[frozenset, bytes]) -> float:
    """두 쪽의 유사도(0~1)"""
    a, b = old[0], new[0]
    words = len(a & b) / len(a | b) if a or b else 1.0
    gap = sum(abs(x - y) for x, y in zip(old[1], new[1], strict=True)) / len(old[1])
    picture = max(0.0, 1 - gap / 15)
    # 글자가 거의 없는 쪽은 그림의 비중을 높인다.
    weight = 0.8 if min(len(a), len(b)) >= 30 else 0.4
    return weight * words + (1 - weight) * picture


def pair_pages(old: Deck, new: Deck) -> dict[int, int]:
    """이전 쪽 번호와 새 쪽 번호를 연결한다. 순서를 유지하며 비교한 뒤, 남은 쪽에서 위치가 바뀐 쪽을 찾는다."""
    a = {p: (pieces(old.texts[p]), old.thumbs[p]) for p in old.texts}
    b = {p: (pieces(new.texts[p]), new.thumbs[p]) for p in new.texts}
    pairs: dict[int, int] = {}
    first = 1
    # 앞에서부터 동일한 쪽
    while first <= min(len(a), len(b)) and likeness(a[first], b[first]) > 0.99:
        pairs[first] = first
        first += 1
    end_a, end_b = len(a), len(b)
    # 뒤에서부터 동일한 쪽
    while end_a >= first and end_b >= first and likeness(a[end_a], b[end_b]) > 0.99:
        pairs[end_a] = end_b
        end_a, end_b = end_a - 1, end_b - 1

    rows, columns = range(first, end_a + 1), range(first, end_b + 1)
    alike = {(i, j): likeness(a[i], b[j]) for i in rows for j in columns}
    best = [[0.0] * (len(columns) + 1) for _ in range(len(rows) + 1)]
    for r, i in enumerate(rows, 1):
        for c, j in enumerate(columns, 1):
            score = alike[i, j]
            joined = best[r - 1][c - 1] + score if score >= MIN_PAIR else 0.0
            best[r][c] = max(joined, best[r - 1][c], best[r][c - 1])
    r, c = len(rows), len(columns)
    while r and c:
        i, j = rows[r - 1], columns[c - 1]
        if alike[i, j] >= MIN_PAIR and best[r][c] == best[r - 1][c - 1] + alike[i, j]:
            pairs[i] = j
            r, c = r - 1, c - 1
        elif best[r][c] == best[r - 1][c]:
            r -= 1
        else:
            c -= 1

    taken = set(pairs.values())
    for i in rows:
        if i not in pairs:
            left = [j for j in columns if j not in taken and alike[i, j] >= MOVED]
            if left:
                pairs[i] = max(left, key=lambda j: alike[i, j])
                taken.add(pairs[i])
    return dict(sorted(pairs.items()))


def redrawn(old: Path, new: Path, pairs: dict[int, int], check: Callable[[], None]) -> set[int]:
    """글자는 같지만 그림이 바뀐 쪽. 글자가 포함된 화면 캡처의 변경을 확인한다."""
    found = set()
    with PDFIUM:
        before = open_pdf(old)
        try:
            after = open_pdf(new)
        except Exception:
            before.close()
            raise
    try:
        for i, j in pairs.items():
            check()
            with PDFIUM:
                a, b = draw(before, i, COMPARE_WIDTH), draw(after, j, COMPARE_WIDTH)
            if a.size != b.size:
                b = b.resize(a.size)
            body = (0, 0, a.width, round(a.height * FOOTER))
            gap = ImageChops.difference(a.crop(body), b.crop(body)).convert("L")
            if sum(gap.histogram()[PIXEL_GAP:]) >= MIN_PIXELS:
                found.add(j)
    finally:
        with PDFIUM:
            before.close()
            after.close()
    return found


def compare(old: Deck, new: Deck, check: Callable[[], None] = lambda: None) -> DeckDiff:
    pairs = pair_pages(old, new)
    same_text = {i: j for i, j in pairs.items() if squeeze(old.texts[i]) == squeeze(new.texts[j])}
    changed = {j for i, j in pairs.items() if i not in same_text} | redrawn(old.path, new.path, same_text, check)
    return DeckDiff(
        pairs=pairs,
        changed=sorted(changed),
        added=sorted(set(new.texts) - set(pairs.values())),
        removed=sorted(set(old.texts) - set(pairs)),
    )


def spans(pages: Iterable[int]) -> list[PageRange]:
    """[3, 4, 5, 9] -> [(3, 5), (9, 9)]"""
    result: list[PageRange] = []
    for page in sorted(set(pages)):
        if result and page == result[-1][1] + 1:
            result[-1] = (result[-1][0], page)
        else:
            result.append((page, page))
    return result


def pages_in(ranges: Iterable[PageRange]) -> list[int]:
    return [page for first, last in ranges for page in range(first, last + 1)]
