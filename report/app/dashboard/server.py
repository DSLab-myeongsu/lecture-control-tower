"""조교 대시보드의 '리포트 승인'과 '강의 자료 관리'에 필요한 데이터를 제공한다.

화면은 dashboard/src/features/reports에 있고, 요청은 server/src/http/reports.js를 거쳐 들어온다.
"""

import errno
import json
import os
import sys
import tempfile
import threading
from _thread import LockType, RLock
from collections import deque
from collections.abc import Callable
from dataclasses import asdict, dataclass
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlsplit

from pydantic import ValidationError

from app.console_log import say, verbose
from app.dashboard.lectures import LecturePages
from app.download import DownloadError, Downloads
from app.lecture.context import is_registered, load_context
from app.lecture.deck import render_page
from app.lecture.manage import LectureDesk, LectureError
from app.pipeline import is_current, research_key
from app.providers.llm import describe
from app.report.handout import Handouts, file_name, summary_name
from app.report.render import (
    REPORT_NAME,
    TEMPLATES,
    RenderError,
    render,
    summary_html,
    to_html,
)
from app.report.write import SCOPE_LABELS
from app.research.evaluate import MIN_EVIDENCE, MIN_SITES, site
from app.schemas import Evidence, OneSource, Slot, StoredReport
from app.store import Store

SLOT_NAMES: dict[Slot, str] = {
    "scenario": "2 실무 적용 시나리오",
    "method": "3 실무 활용 방법",
    "exercise": "4 응용 실습 과제",
}
FONT = TEMPLATES / "fonts/PretendardVariable.ttf"
# 요청 본문의 최대 크기(바이트). 수정한 강의 자료 초안이 가장 크다.
MAX_BODY = 5_000_000
# 수강생 요청에는 설문 제출 번호 두 개만 들어 있다.
MAX_HANDOUT_BODY = 1000

_CLIENT_DISCONNECT_ERRNOS = frozenset(
    code
    for code in (
        getattr(errno, "EPIPE", None),
        getattr(errno, "ECONNRESET", None),
        getattr(errno, "ECONNABORTED", None),
        getattr(errno, "ESHUTDOWN", None),
    )
    if code is not None
)
_WIN_CLIENT_DISCONNECT_ERRORS = frozenset({10053, 10054})


def _is_client_disconnect(exc: BaseException | None) -> bool:
    """클라이언트가 응답 수신 중 연결을 정상·일시 중단한 오류인지 판별한다."""
    if exc is None:
        return False
    if isinstance(exc, (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)):
        return True
    if isinstance(exc, OSError):
        if exc.errno in _CLIENT_DISCONNECT_ERRNOS:
            return True
        if getattr(exc, "winerror", None) in _WIN_CLIENT_DISCONNECT_ERRORS:
            return True
    return False


@dataclass(frozen=True)
class Notice:
    """요청을 처리한 결과로 화면에 표시할 안내"""

    text: str
    detail: str = ""
    failed: bool = False


@dataclass(frozen=True)
class Progress:
    """설문을 받아 리포트를 만드는 동안 화면에 표시할 상태"""

    # 만들고 있는 그룹의 이름
    making: list[str]
    # 대기 중인 그룹의 수
    waiting: int = 0
    # 산업과 직무를 모두 답하지 않아 요약본만 받는 수강생 수
    summary_only: int = 0
    # 담당자가 확인해야 하는 문제
    problems: tuple[str, ...] = ()
    # 전체 비용 상한에 도달했을 때의 안내
    cost_warning: str = ""


class NotFound(RuntimeError):
    """없는 주소나 데이터를 요청한 경우의 오류"""


class ReportEvents:
    """리포트 및 강의 자료 상태 변경을 로컬 이벤트 스트림(SSE)으로 알린다."""

    def __init__(self, history_limit: int = 64) -> None:
        self._cond = threading.Condition()
        self._seq = 0
        self._history: deque[tuple[int, dict[str, object]]] = deque(maxlen=history_limit)
        self._closed = False

    def emit(self, scope: str = "all", reason: str = "updated", **extra: object) -> None:
        with self._cond:
            if self._closed:
                return
            self._seq += 1
            payload: dict[str, object] = {"seq": self._seq, "scope": scope, "reason": reason, **extra}
            self._history.append((self._seq, payload))
            self._cond.notify_all()

    def current_seq(self) -> int:
        with self._cond:
            return self._seq

    def wait_next(self, last_seq: int, timeout: float = 15.0) -> tuple[int, list[dict[str, object]], bool]:
        with self._cond:
            if self._closed:
                return last_seq, [], True
            if self._seq <= last_seq:
                self._cond.wait(timeout)
            if self._closed:
                return last_seq, [], True
            if self._seq <= last_seq:
                return last_seq, [], False
            if self._history and last_seq < self._history[0][0] - 1:
                return self._seq, [{"seq": self._seq, "scope": "all", "reason": "resync"}], False
            events = [dict(item) for seq, item in self._history if seq > last_seq]
            return self._seq, events, False

    def is_closed(self) -> bool:
        with self._cond:
            return self._closed

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()


# 담당자가 읽은 리포트와 그 작성 시각을 받아 승인하고 결과를 반환한다.
Approve = Callable[[StoredReport, datetime], Notice]
# 강의 자료가 바뀐 리포트의 PDF를 정리하거나 리포트를 다시 만든다. 진행 상황은 두 번째 인자로 전달한다.
Refresh = Callable[[str, Callable[[str], None]], None]


def source_view(evidence: Evidence, organization: str = "", sentence: str = "") -> dict:
    """리포트의 문장과 원문을 비교할 수 있도록 구성한다."""
    return {
        "organization": organization,
        "sentence": sentence,
        "quote": evidence.passage,
        "name": evidence.publisher or evidence.title,
        "published": evidence.published or "작성일 모름",
        "url": evidence.url if evidence.url.startswith(("http://", "https://")) else "",
        "label": f"{SCOPE_LABELS[evidence.scope]} 사례 · {evidence.industry}" if evidence.scope != "same" else "",
    }


def one_source_reason(item: OneSource) -> str:
    """해당 칸의 출처를 1곳으로 판단한 이유"""
    count, places = len(item.evidence), {site(e.url) for e in item.evidence}
    if len(places) > 1:
        found = f"근거 {count}개를 {len(places)}개 사이트에서 찾았지만 모두 같은 보도자료를 옮긴 글입니다."
    elif count > 1:
        found = f"근거 {count}개가 모두 한 사이트({places.pop()})에서 나왔습니다."
    else:
        found = f"근거가 {places.pop()}에서 찾은 1개뿐입니다."
    return f"{found} 원래 기준은 근거 {MIN_EVIDENCE}개, 출처 {MIN_SITES}곳입니다."


def usable(report: StoredReport) -> bool:
    """리포트에 사용한 강의 자료가 이후에 바뀌지 않았는지 확인한다."""
    lecture_id = report.persona.lecture_id
    return is_registered(lecture_id) and is_current(report, load_context(lecture_id))


def can_approve_unread(report: StoredReport) -> bool:
    """검증 문제가 남았거나 출처가 1곳인 리포트는 일괄 승인할 수 없다."""
    return report.held and not report.issues and not report.one_source


def make_pdf(report: StoredReport) -> bytes:
    """현재 상태의 리포트를 PDF로 만든다. 승인 전에는 '배포 전' 표시를 추가한다."""
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
        out = Path(folder) / "report"
        render(report, out)
        return out.with_suffix(".pdf").read_bytes()


def pdf_name(report: StoredReport) -> str:
    persona = report.persona
    return file_name(REPORT_NAME, *persona.answered, persona.level, "승인 전" if report.held else "")


class DashboardServer(ThreadingHTTPServer):
    daemon_threads = True
    # Windows에서는 이 설정을 켜면 이미 사용 중인 포트도 열리므로 끈다.
    allow_reuse_address = os.name != "nt"
    # 수강생이 동시에 내려받아도 연결을 거절하지 않도록 대기열을 늘린다.
    request_queue_size = 128

    def __init__(
        self,
        store: Store,
        learners: dict[str, list[str]],
        approve: Approve,
        desk: LectureDesk,
        refresh: Refresh,
        remake: Refresh,
        handouts: Handouts,
        progress: Callable[[], Progress],
        downloads: Downloads,
        port: int = 0,
        events: ReportEvents | None = None,
        wake: Callable[[], None] | None = None,
        learners_lock: LockType | RLock | None = None,
    ):
        """learners는 그룹별 수강생이다. port가 0이면 빈 포트를 쓴다."""
        # 다른 컴퓨터의 접속을 허용하지 않는다.
        super().__init__(("127.0.0.1", port), Handler)
        self.store, self.learners, self.approve = store, learners, approve
        self.learners_lock = learners_lock
        self.desk, self.refresh, self.remake = desk, refresh, remake
        self.handouts, self.progress, self.downloads = handouts, progress, downloads
        self.events = events or ReportEvents()
        self.wake = wake
        self.lectures = LecturePages(desk, store, learners, learners_lock=learners_lock)
        self.host = f"127.0.0.1:{self.server_port}"
        # 버튼을 중복으로 눌러도 순서대로 처리하되, 대용량 강의 자료 등록이 리포트 승인을 막지 않도록 락을 분리한다.
        self.lock = threading.Lock()
        self.lecture_lock = threading.Lock()
        self._sse_slots = threading.BoundedSemaphore(16)
        self._preview_pdf_guard = threading.Lock()
        self._preview_pdf_locks: dict[str, threading.Lock] = {}

    def preview_pdf_lock(self, group_id: str) -> threading.Lock:
        with self._preview_pdf_guard:
            lock = self._preview_pdf_locks.get(group_id)
            if lock is None:
                if len(self._preview_pdf_locks) >= 128:
                    for stale_id in [key for key, item in self._preview_pdf_locks.items() if not item.locked()]:
                        del self._preview_pdf_locks[stale_id]
                lock = self._preview_pdf_locks[group_id] = threading.Lock()
            return lock

    def handle_error(self, request, client_address) -> None:
        """클라이언트가 먼저 연결을 중단한 경우에는 불필요한 traceback을 출력하지 않는다."""
        if _is_client_disconnect(sys.exc_info()[1]):
            return
        import traceback

        trace = " ".join(traceback.format_exc().strip().splitlines()[-3:])[:500]
        say(f"HTTP 서버 내부 예외({client_address}): {trace}", level="error")

    def server_close(self) -> None:
        self.events.close()
        super().server_close()

    def status(self) -> dict:
        """대시보드의 메뉴와 경고에 표시할 상태"""
        return {"waiting": len(self.store.held_reports()), "costWarning": self.progress().cost_warning}

    # 리포트 승인

    def find(self, group_id: str) -> StoredReport:
        if report := self.store.load_report(group_id):
            return report
        raise NotFound("저장되어 있지 않은 리포트입니다.")

    def _learners_for(self, group_id: str) -> list[str]:
        if self.learners_lock is not None:
            with self.learners_lock:
                return list(self.learners.get(group_id, []))
        return list(self.learners.get(group_id, []))

    def row(self, report: StoredReport) -> dict:
        persona, current = report.persona, usable(report)
        return {
            "group": report.group_id,
            "createdAt": report.created_at.isoformat(),
            "approvedAt": report.approved_at.isoformat() if report.approved_at else None,
            "answered": persona.answered,
            "level": persona.level,
            "steps": report.step_names,
            "cases": len(report.evidence),
            "issues": len(report.issues),
            "oneSource": bool(report.one_source),
            "held": report.held,
            "current": current,
            "clean": current and can_approve_unread(report),
            "learners": self._learners_for(report.group_id),
        }

    def reports(self) -> dict:
        blocked = [(group_id.split("|"), group_id, reason) for group_id, reason in self.store.blocked_groups()]
        progress = self.progress()
        return {
            "reports": [self.row(r) for r in self.store.all_reports()],
            "blocked": [
                {
                    "group": group_id,
                    "answered": [answer for answer in parts[1:3] if answer],
                    "level": parts[3],
                    "reason": reason,
                    "learners": self._learners_for(group_id),
                }
                for parts, group_id, reason in blocked
            ],
            "progress": {
                "making": progress.making,
                "waiting": progress.waiting,
                "summaryOnly": progress.summary_only,
                "problems": progress.problems,
            },
        }

    def report(self, group_id: str) -> dict:
        report = self.find(group_id)
        cited, used = {e.evidence_id: e for e in report.evidence}, {e.key for e in report.evidence}
        others = [
            e
            for e in self.store.load_evidence(research_key(report.persona))
            if e.key in report.basis and e.key not in used
        ]
        return self.row(report) | {
            "problems": [{"slot": SLOT_NAMES[i.slot], "text": i.problem} for i in report.issues],
            "oneSources": [
                {
                    "slot": SLOT_NAMES[o.slot],
                    "reason": one_source_reason(o),
                    "sources": [source_view(e) for e in o.evidence],
                }
                for o in report.one_source
            ],
            "sources": [
                source_view(cited[c.evidence_id], c.organization, c.body)
                for c in report.content.scenario.cases
                if c.evidence_id in cited
            ],
            "others": [source_view(e) for e in others],
        }

    def approve_one(self, body: dict) -> Notice:
        group = body.get("group")
        created_at = body.get("createdAt")
        if not isinstance(group, str) or not isinstance(created_at, str):
            raise ValueError("승인 대상 정보가 올바르지 않습니다.")
        with self.lock:
            report = self.find(group)
            if not report.held:
                return Notice("이미 승인한 리포트입니다.", failed=True)
            return self.approve(report, datetime.fromisoformat(created_at))

    def approve_all(self, body: dict) -> Notice:
        """화면에 표시된 리포트만 일괄 승인한다. 이후에 다시 작성된 리포트는 승인하지 않는다."""
        entries = body.get("reports")
        if not isinstance(entries, list):
            raise ValueError("일괄 승인 목록 형식이 올바르지 않습니다.")
        parsed_entries: list[tuple[str, str]] = []
        for item in entries:
            if (
                not isinstance(item, (list, tuple))
                or len(item) != 2
                or not isinstance(item[0], str)
                or not isinstance(item[1], str)
            ):
                raise ValueError("일괄 승인 항목 형식이 올바르지 않습니다.")
            parsed_entries.append((item[0], item[1]))
        with self.lock:
            done, failed = 0, []
            stored = {r.group_id: r for r in self.store.all_reports()}
            for group_id, seen in parsed_entries:
                report = stored.get(group_id)
                if report is None or not can_approve_unread(report):
                    continue
                try:
                    self.approve(report, datetime.fromisoformat(seen))
                    done += 1
                except Exception as e:  # noqa: BLE001
                    # 하나의 오류로 나머지 승인을 중단하지 않는다.
                    failed.append(f"{' / '.join([*report.persona.answered, report.persona.level])}: {e or type(e).__name__}")
            text = f"리포트 {done}종을 승인했습니다." if done else "승인할 수 있는 리포트가 없습니다."
            return Notice(text, " ".join(failed), failed=bool(failed) or not done)

    # 강의 자료 관리

    def lecture_action(self, action: str, body: dict[str, str]) -> Notice:
        lecture_id = body.get("lecture")
        if not isinstance(lecture_id, str):
            raise ValueError("강의 식별자가 올바르지 않습니다.")
        if action == "approve":
            # 헤드리스 Chrome 레이아웃 검증(edit)은 락 밖에서 수행해 다른 강의 관리 요청을 블로킹하지 않는다.
            draft = self.lectures.edit(body)
            with self.lecture_lock:
                self.desk.register(draft)
                has_reports = bool(self.lectures.reports(draft.lecture_id))
                if has_reports:
                    self.desk.run(
                        draft.lecture_id,
                        "리포트 정리",
                        lambda job: self.refresh(draft.lecture_id, job.log.append),
                    )
            return self._finish_approve_lecture(draft.lecture_id, has_reports)
        with self.lecture_lock:
            match action:
                case "continue":
                    self.desk.start(lecture_id, confirmed=True)
                case "stop":
                    self.desk.halt(lecture_id)
                case "discard":
                    if self.desk.state(lecture_id) == "running":
                        raise LectureError("하고 있는 일을 먼저 멈춰 주세요.")
                    self.desk.discard(lecture_id)
                    return Notice("넣은 강의 자료와 초안을 지웠습니다. 등록된 강의는 그대로입니다.")
                case "save":
                    draft = self.lectures.edit(body)
                    detail = "" if draft.fits else "요약이 한 쪽을 넘지만 그대로 승인할 수 있습니다."
                    return Notice("고친 내용을 저장했습니다.", detail)
                case "remake":
                    self.desk.run(lecture_id, "리포트 다시 만들기", lambda job: self.remake(lecture_id, job.log.append))
                case _:
                    raise NotFound("없는 기능입니다.")
        return Notice("")

    def prepare_summary(self, lecture_id: str) -> str:
        """요약본 PDF를 미리 만든다. 실패해도 승인은 유지하고 이유를 반환한다."""
        try:
            self.handouts.summary(lecture_id)
        except (OSError, RenderError) as e:
            return f"요약본 PDF는 만들지 못했습니다. {e}"
        return "요약본 PDF도 만들어 두었습니다."

    def _finish_approve_lecture(self, lecture_id: str, has_reports: bool) -> Notice:
        made = self.prepare_summary(lecture_id)
        if not has_reports:
            return Notice("강의 자료를 적용했습니다.", f"이제 이 강의의 리포트를 만들 수 있습니다. {made}")
        return Notice("강의 자료를 적용했습니다.", f"이미 만든 리포트의 요약과 쪽 번호를 고치고 있습니다. {made}")

    def summary_pdf(self, lecture_id: str) -> tuple[bytes, str]:
        # 등록되지 않은 강의는 여기서 오류로 처리한다.
        self.desk.place(lecture_id)
        if not is_registered(lecture_id):
            raise LectureError("아직 등록하지 않은 강의입니다.")
        return self.handouts.summary(lecture_id).read_bytes(), summary_name(lecture_id)

    def summary_page(self, lecture_id: str) -> str:
        draft = self.desk.draft(lecture_id)
        if draft is None:
            raise NotFound("초안이 없습니다.")
        return summary_html(draft.lecture_id, draft.summary, font="../font.ttf")

    def slide(self, lecture_id: str, which: str, page: str) -> bytes:
        """강의 자료 한 쪽의 그림"""
        path = self.lectures.pdf(lecture_id, which)
        if not (path.exists() and page.isdigit()):
            raise NotFound("없는 쪽입니다.")
        rendered = render_page(path, int(page), 960)
        if rendered is None:
            raise NotFound("없는 쪽입니다.")
        return rendered


REQUEST_SOCKET_TIMEOUT = 30.0
UPLOAD_SOCKET_TIMEOUT = 115.0


class Handler(BaseHTTPRequestHandler):
    server: DashboardServer

    def setup(self) -> None:
        super().setup()
        self.connection.settimeout(REQUEST_SOCKET_TIMEOUT)

    def do_GET(self) -> None:
        self.handle_request(self.get)

    def do_POST(self) -> None:
        self.handle_request(self.post)

    def finish(self) -> None:
        try:
            super().finish()
        except OSError as e:
            if not _is_client_disconnect(e):
                raise

    def handle_request(self, work: Callable[[str, dict[str, str]], None]) -> None:
        """팀 서버를 거친 요청만 처리하고, 오류는 이유와 함께 응답한다."""
        try:
            # 팀 서버는 아래의 두 헤더를 전달하지 않으므로, 있으면 다른 웹사이트가 브라우저로 직접 보낸 요청이다.
            if self.headers.get("Host") != self.server.host or self.headers.get("Origin") or self.headers.get("Sec-Fetch-Site"):
                self.close_connection = True
                return self.reply(403)
            url = urlsplit(self.path)
            work(url.path, {k: v[0] for k, v in parse_qs(url.query).items()})
        except OSError as e:
            if _is_client_disconnect(e):
                # 응답을 받는 도중에 화면을 닫거나 클라이언트 연결이 중단된 경우이다.
                self.close_connection = True
                return
            self.close_connection = True
            try:
                self.json({"error": str(e) or type(e).__name__}, 400)
            except OSError as reply_err:
                if not _is_client_disconnect(reply_err):
                    raise
        except (NotFound, ValidationError, ValueError, LectureError, DownloadError, RenderError) as e:
            # 읽지 않은 본문이 남아 있을 수 있으므로 연결을 재사용하지 않는다.
            self.close_connection = True
            reason = describe(e) if isinstance(e, ValidationError) else str(e) or type(e).__name__
            try:
                self.json({"error": reason}, 404 if isinstance(e, NotFound) else 400)
            except OSError as reply_err:
                if not _is_client_disconnect(reply_err):
                    raise
        except Exception as e:  # noqa: BLE001
            self.close_connection = True
            summary = " ".join(str(e).split())[:200]
            import traceback

            tb_text = traceback.format_exc().strip()
            say(f"요청 처리 중 예기치 않은 오류({type(e).__name__}): {summary}", level="error")
            if tb_text:
                if verbose():
                    say(tb_text, level="debug")
                else:
                    compact_tb = " | ".join(line.strip() for line in tb_text.splitlines()[-4:])[:500]
                    say(f"오류 스택 요약: {compact_tb}", level="error")
            try:
                self.json({"error": "리포트 서버 내부 오류가 발생했습니다."}, 500)
            except OSError as reply_err:
                if not _is_client_disconnect(reply_err):
                    raise

    def get(self, path: str, query: dict[str, str]) -> None:
        server, group_id, lecture_id = self.server, query.get("group", ""), query.get("lecture", "")
        match path:
            case "/status":
                self.json(server.status())
            case "/events":
                self.event_stream()
            case "/list":
                self.json(server.reports())
            case "/report":
                self.json(server.report(group_id))
            case "/report.html":
                self.reply(200, to_html(server.find(group_id), font="font.ttf").encode())
            case "/report.pdf":
                report = server.find(group_id)
                if not report.held:
                    pdf = server.handouts.report(report).read_bytes()
                else:
                    with server.preview_pdf_lock(group_id):
                        pdf = make_pdf(report)
                self.attach(pdf, pdf_name(report))
            case "/lectures":
                self.json(server.lectures.cards())
            case "/lecture":
                self.json(server.lectures.detail(lecture_id))
            case "/lecture/summary.html":
                self.reply(200, server.summary_page(lecture_id).encode())
            case "/lecture/summary.pdf":
                self.attach(*server.summary_pdf(lecture_id))
            case "/lecture/slide":
                self.reply(200, server.slide(lecture_id, query.get("which", ""), query.get("page", "")), "image/jpeg")
            case "/font.ttf":
                font_bytes = getattr(self.server, "_font_bytes", None)
                if font_bytes is None:
                    font_bytes = FONT.read_bytes()
                    self.server._font_bytes = font_bytes
                self.reply(200, font_bytes, "font/ttf", {"Cache-Control": "private, max-age=86400"})
            case _:
                raise NotFound("없는 주소입니다.")

    def post(self, path: str, query: dict[str, str]) -> None:
        if path == "/wake":
            if self.server.wake:
                self.server.wake()
            return self.json({"ok": True})
        raw_length = (self.headers.get("Content-Length") or "0").strip()
        if not raw_length.isdigit():
            raise ValueError("Content-Length 헤더가 올바르지 않습니다.")
        size = int(raw_length)
        if path == "/lecture/upload":
            self.connection.settimeout(UPLOAD_SOCKET_TIMEOUT)
            raw_name = unquote(self.headers.get("X-Name", "")).replace("\\", "/")
            cleaned_name = "".join(ch for ch in raw_name if ord(ch) >= 32 and ord(ch) != 127)
            base_name = Path(cleaned_name).name[:200].strip()
            name = base_name if base_name and base_name not in {".", ".."} else "강의 자료.pdf"
            self.server.desk.upload(query.get("lecture", ""), name, self.rfile, size)
            return self.json(asdict(Notice("")))
        if not 0 < size <= MAX_BODY:
            raise ValueError("요청이 비어 있거나 너무 큽니다.")
        if path == "/handout" and size > MAX_HANDOUT_BODY:
            raise ValueError("요청이 너무 큽니다.")
        body = json.loads(self.rfile.read(size))
        if not isinstance(body, dict):
            raise ValueError("요청 본문은 JSON 객체여야 합니다.")
        if path == "/handout":
            return self.handout(body)
        if path == "/approve":
            notice = self.server.approve_one(body)
        elif path == "/approve-all":
            notice = self.server.approve_all(body)
        elif path.startswith("/lecture/"):
            notice = self.server.lecture_action(path.removeprefix("/lecture/"), body)
        else:
            raise NotFound("없는 주소입니다.")
        self.json(asdict(notice))

    def event_stream(self) -> None:
        """로컬 서버에 리포트·강의 자료 상태 변경을 SSE로 전달한다."""
        if not self.server._sse_slots.acquire(blocking=False):
            self.json({"error": "이벤트 스트림 연결 한도를 초과했습니다."}, 503)
            return
        self.close_connection = True
        self.connection.settimeout(None)
        try:
            self.send_response(200)
            for name, value in {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-store",
                "Connection": "keep-alive",
                "X-Content-Type-Options": "nosniff",
            }.items():
                self.send_header(name, value)
            self.end_headers()
            seq = self.server.events.current_seq()
            self.wfile.write(b": connected\n\n")
            self.wfile.flush()
            while True:
                seq, events, closed = self.server.events.wait_next(seq, timeout=15.0)
                if closed:
                    break
                if events:
                    for item in events:
                        line = f"data: {json.dumps(item, ensure_ascii=False)}\n\n".encode()
                        self.wfile.write(line)
                else:
                    self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
        except OSError as e:
            if not (_is_client_disconnect(e) or self.server.events.is_closed()):
                raise
        finally:
            self.server._sse_slots.release()

    def handout(self, body: dict) -> None:
        """강의 후 설문을 제출한 수강생의 PDF. 수강생에게 표시할 안내만 403으로 응답한다."""
        try:
            pdf = self.server.downloads.find(str(body.get("submission") or ""), str(body.get("evaluation") or ""))
        except DownloadError as e:
            return self.json({"error": str(e)}, 403)
        except Exception as e:  # noqa: BLE001
            self.server.downloads.say(f"추가 자료를 제공하지 못했습니다. {e or type(e).__name__}", "")
            return self.json({"error": "추가 자료를 준비하지 못했습니다."}, 500)
        self.attach(*pdf)

    def attach(self, pdf: bytes, name: str) -> None:
        self.reply(200, pdf, "application/pdf", {"Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}"})

    def json(self, body: object, status: int = 200) -> None:
        self.reply(status, json.dumps(body, ensure_ascii=False).encode(), "application/json; charset=utf-8")

    def reply(
        self,
        status: int,
        body: bytes = b"",
        kind: str = "text/html; charset=utf-8",
        headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(status)
        fixed = {
            "Content-Type": kind,
            "Content-Length": str(len(body)),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        }
        for name, value in (fixed | (headers or {})).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args) -> None:
        """정상 요청은 터미널에 출력하지 않는다."""
