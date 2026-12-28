"""수강생에게 제공할 PDF를 만들고, 내용이나 모양이 바뀐 경우에만 다시 만든다."""

import hashlib
import os
import re
import tempfile
import threading
import time
from collections.abc import Callable
from pathlib import Path

from app.lecture.context import load_summary
from app.questions import title
from app.report.render import (
    SUMMARY_NAME,
    RenderError,
    find_browser,
    print_pdf,
    render,
    summary_html,
    to_html,
)
from app.schemas import LectureId, StoredReport


def file_name(*parts: str) -> str:
    """내려받을 때 표시할 이름에서 파일 이름에 사용할 수 없는 문자를 제외한다."""
    return re.sub(r'[\\/:*?"<>|\s]+', " ", "_".join(filter(None, parts))) + ".pdf"


def summary_name(lecture_id: LectureId) -> str:
    return file_name(SUMMARY_NAME, title(lecture_id))


class Handouts:
    """승인된 리포트와 요약본의 PDF를 보관한다. 같은 그룹의 수강생은 동일한 파일을 받는다."""

    def __init__(self, folder: Path):
        self.folder = folder
        self._guard = threading.Lock()
        self._locks: dict[str, tuple[threading.Lock, int]] = {}

    def summary(self, lecture_id: LectureId) -> Path:
        """강의 자료를 승인할 때 미리 만드는 강의 요약본"""
        html = summary_html(lecture_id, load_summary(lecture_id), alone=True)

        def make(out: Path) -> None:
            out.with_suffix(".html").write_text(html, encoding="utf-8")
            print_pdf(out.with_suffix(".html"), out.with_suffix(".pdf"), find_browser())

        return self._keep(f"summary_{lecture_id}", html, make)

    def report(self, report: StoredReport) -> Path:
        if report.held:
            raise RenderError("아직 승인하지 않은 리포트입니다.")
        name = "report_" + hashlib.sha256(report.group_id.encode()).hexdigest()[:24]
        return self._keep(name, to_html(report), lambda out: render(report, out))

    def _keep(self, name: str, html: str, make: Callable[[Path], object]) -> Path:
        """html이 이전과 같으면 기존 PDF를 사용한다."""
        pdf, mark = self.folder / f"{name}.pdf", self.folder / f"{name}.txt"
        now = hashlib.sha256(html.encode()).hexdigest()
        with self._guard:
            lock, holders = self._locks.get(name, (threading.Lock(), 0))
            self._locks[name] = (lock, holders + 1)
        try:
            with lock:
                if pdf.exists() and mark.exists() and mark.read_text() == now:
                    return pdf
                self.folder.mkdir(parents=True, exist_ok=True)
                # 다른 수강생이 내려받는 중일 수 있으므로 완성한 뒤 한 번에 교체한다.
                with tempfile.TemporaryDirectory(dir=self.folder, ignore_cleanup_errors=True) as work:
                    out = Path(work) / name
                    make(out)
                    os.replace(out.with_suffix(".pdf"), pdf)
                mark.write_text(now)
            return pdf
        finally:
            with self._guard:
                current = self._locks.get(name)
                if current is not None:
                    lock_obj, holders = current
                    if holders <= 1:
                        self._locks.pop(name, None)
                    else:
                        self._locks[name] = (lock_obj, holders - 1)

    def prune(self, max_age_seconds: float | None = None, max_reports: int | None = None) -> int:
        """오래되거나 개수를 초과한 report_*.pdf 캐시를 정리한다."""
        if not self.folder.is_dir():
            return 0
        now = time.time()
        entries: list[tuple[float, Path]] = []
        for pdf in self.folder.glob("report_*.pdf"):
            try:
                entries.append((pdf.stat().st_mtime, pdf))
            except OSError:
                continue
        entries.sort(key=lambda item: item[0], reverse=True)
        removed = 0
        for idx, (mtime, pdf) in enumerate(entries):
            expired = max_age_seconds is not None and (now - mtime) > max_age_seconds
            overflow = max_reports is not None and idx >= max_reports
            if not (expired or overflow):
                continue
            name = pdf.stem
            with self._guard:
                if name in self._locks:
                    continue
            pdf.unlink(missing_ok=True)
            pdf.with_suffix(".txt").unlink(missing_ok=True)
            removed += 1
        return removed
