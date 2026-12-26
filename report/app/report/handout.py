"""수강생에게 제공할 PDF를 만들고, 내용이나 모양이 바뀐 경우에만 다시 만든다."""

import hashlib
import os
import re
import tempfile
import threading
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
        self._locks: dict[str, threading.Lock] = {}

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
            lock = self._locks.setdefault(name, threading.Lock())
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
