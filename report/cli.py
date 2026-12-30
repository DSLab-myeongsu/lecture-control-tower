"""리포트 기능을 켠다. 강의 전 설문이 들어올 때마다 리포트를 만들고, 조교 대시보드에 승인할 내용을 제공한다.

python cli.py    끌 때는 Ctrl+C를 누른다.
"""

import os
import signal
import sqlite3
import sys
import threading
from collections.abc import Callable
from contextlib import ExitStack
from pathlib import Path

from pydantic import ValidationError

from app import settings
from app.console_log import say
from app.dashboard.server import DashboardServer, ReportEvents
from app.download import Downloads
from app.intake import read_intake, survey_files
from app.lecture.manage import LectureDesk
from app.pipeline import ReportError, Tools
from app.providers.llm import LLM, LLMError, Meter
from app.providers.pages import PageReader
from app.providers.search import SearchError, search_from_env
from app.questions import QuestionsError, courses
from app.report.handout import Handouts
from app.report.render import RenderError, find_browser, overflowing, summary_fits
from app.research.evaluate import (
    CHECK_DAYS,
    MAX_SOURCE_YEARS,
    SettingError,
    number_setting,
    switch_setting,
)
from app.service import Service
from app.store import Store

ROOT = Path(__file__).parent
OUTPUT = ROOT / "output"
DATABASE = OUTPUT / "reports.sqlite3"
# 팀 서비스가 설문을 저장하는 위치
SERVER = ROOT.parent / "server"
TEAM_SURVEY = "data/survey/responses.jsonl"
# 팀 서버가 접속하는 포트. server/src/http/reports.js의 기본값과 같아야 한다.
SCREEN_PORT = 3939
# 설정을 고쳐야 하므로 다시 켜지 않아도 되는 종료 코드. scripts/reports.mjs와 같아야 한다.
NEEDS_SETTING = 2
# 작성 모델과 다른 회사의 모델을 사용한다.
DEFAULT_VERIFIER = "deepseek/deepseek-v4.1-flash"
# 리포트 하나의 모델 비용 상한(달러)
DEFAULT_LIMIT_USD = 0.5
# 실행 한 번의 전체 모델 비용 상한(달러)
DEFAULT_TOTAL_USD = 5.0
# 동시에 만드는 리포트 수
DEFAULT_PARALLEL = 10
# 강의 자료 하나를 정리하는 모델 비용 상한(달러)
DEFAULT_LECTURE_USD = 1.0

def lecture_llm() -> LLM:
    """한 번에 많은 쪽을 전달하므로 응답을 기다리는 시간을 늘린다."""
    limit = number_setting("MAX_LECTURE_USD", DEFAULT_LECTURE_USD)
    return LLM.from_env(meter=Meter(limit, name="강의 자료를 정리하는 모델 비용"), timeout=600)


class ShutdownRequest:
    """외부 시그널이나 테스트에서 안전하게 종료를 요청하기 위한 플래그."""

    def __init__(self) -> None:
        self._event = threading.Event()

    def request(self) -> None:
        self._event.set()

    def is_set(self) -> bool:
        return self._event.is_set()


def watch_shutdown_pipe(shutdown: ShutdownRequest, descriptor: int = 0) -> threading.Thread:
    """관리 프로세스의 파이프가 닫히면 운영체제에 관계없이 정상 종료를 요청한다."""
    def wait_for_eof() -> None:
        try:
            while os.read(descriptor, 1024):
                pass
        except OSError:
            pass
        shutdown.request()

    # buffered stdin 대신 os.read를 사용해 인터프리터 종료 시 잠금 경합을 피한다.
    thread = threading.Thread(target=wait_for_eof, daemon=True)
    thread.start()
    return thread


def _close_quietly(resource: object) -> None:
    closer = getattr(resource, "close", None)
    if callable(closer):
        closer()


def tool_maker(
    store: Store,
    total: Meter,
    resources: ExitStack | None = None,
    stopping: threading.Event | None = None,
) -> Callable[[Callable[[str], None]], Tools]:
    """리포트 생성에 필요한 도구를 준비한다. 설정이나 키의 오류는 비용이 발생하기 전에 확인한다."""
    # PDF 생성에 필요한 브라우저를 확인한다.
    find_browser()
    number_setting("MAX_SOURCE_YEARS", MAX_SOURCE_YEARS)
    number_setting("CHECK_DAYS", CHECK_DAYS)
    review_all = switch_setting("REVIEW_ALL", True)
    # 키가 있는지 확인한다.
    LLM.from_env().close()
    limit = number_setting("MAX_COST_USD", DEFAULT_LIMIT_USD)
    search = search_from_env(lambda message: say(message, level="warn"), stopping=stopping)
    if resources is not None:
        resources.callback(_close_quietly, search)
    try:
        reader = PageReader()
    except BaseException:
        if resources is None:
            _close_quietly(search)
        raise
    if resources is not None:
        resources.callback(_close_quietly, reader)

    def make(log: Callable[[str], None]) -> Tools:
        meter = Meter(limit, total, name="리포트 한 개의 모델 비용")
        created: list[LLM] = []
        try:
            llm = LLM.from_env(meter=meter)
            created.append(llm)
            writer = LLM.from_env("WRITE_MODEL", llm.model, meter)
            created.append(writer)
            verifier = LLM.from_env("VERIFY_MODEL", DEFAULT_VERIFIER, meter)
            created.append(verifier)
        except BaseException:
            for model in reversed(created):
                _close_quietly(model)
            _close_quietly(meter)
            raise
        return Tools(
            store=store,
            llm=llm,
            writer=writer,
            verifier=verifier,
            search=search,
            reader=reader,
            overflowing=overflowing,
            review_all=review_all,
            log=log,
        )

    return make


def run_service(shutdown: ShutdownRequest | None = None) -> None:
    """강의 전 설문을 계속 받아 리포트를 만들고 조교 대시보드의 요청을 처리한다."""
    # 팀의 설문 문항을 읽을 수 있는지 먼저 확인한다.
    courses()
    # 팀 서버는 server 폴더에서 실행되므로 상대 경로도 그 폴더를 기준으로 해석한다.
    database = SERVER / (os.environ.get("SURVEY_DATABASE", "").strip() or TEAM_SURVEY)
    days = max(1, int(number_setting("SURVEY_DAYS", 1)))
    download_days = max(1, int(number_setting("DOWNLOAD_DAYS", 1)))
    number_setting("RETENTION_DAYS", 14)
    parallel = max(1, int(number_setting("PARALLEL", DEFAULT_PARALLEL)))
    total = Meter(number_setting("MAX_TOTAL_USD", DEFAULT_TOTAL_USD), name="이번 실행의 전체 모델 비용")
    store, handouts = Store(DATABASE), Handouts(OUTPUT / "handouts")
    events = ReportEvents()
    shutdown_request = shutdown or ShutdownRequest()
    stopping = threading.Event()
    with ExitStack() as resources:
        make_tools = tool_maker(store, total, resources, stopping)
        service = Service(
            store, lambda: read_intake(database, days), make_tools, handouts, total, parallel, say,
            warn=lambda text, name="": say(text, name, level="warn"),
            error=lambda text, name="": say(text, name, level="error"),
            debug=lambda text, name="": say(text, name, level="debug"),
            on_change=events.emit,
        )
        desk = LectureDesk(OUTPUT / "lectures", store, lecture_llm, summary_fits, find_browser, on_change=events.emit)
        service.desk = desk
        port = int(number_setting("SCREEN_PORT", SCREEN_PORT))
        try:
            server = DashboardServer(
                store,
                service.learners,
                service.approve,
                desk,
                service.refresh,
                service.remake,
                handouts,
                service.progress,
                Downloads(database, store, handouts, download_days, lambda text, name="": say(text, name, level="warn")),
                port,
                events=events,
                wake=service.wake.set,
                learners_lock=service.lock,
            )
        except (OSError, OverflowError) as e:
            raise ReportError(
                f"조교 대시보드와 연결할 포트 {port}번을 열지 못했습니다. 리포트 기능이 이미 켜져 있으면 그것을 먼저 끄세요. "
                f"다른 기능이 쓰는 포트이면 {settings.where('SCREEN_PORT')}에 다른 번호를 적으세요.\n{e}"
            ) from e
        if hasattr(server, "timeout"):
            server.timeout = 0.5
        say("리포트 기능 실행 중 · 강의 전 설문 대기")
        say(f"설문 파일: {survey_files(database)[0]}", level="debug")
        previous_sigterm = None
        if hasattr(signal, "SIGTERM") and threading.current_thread() is threading.main_thread():
            def _handle_sigterm(_signum, _frame) -> None:
                shutdown_request.request()

            previous_sigterm = signal.signal(signal.SIGTERM, _handle_sigterm)
        try:
            if not shutdown_request.is_set():
                service.start()
            while not shutdown_request.is_set():
                server.handle_request()
        except KeyboardInterrupt:
            shutdown_request.request()
        finally:
            try:
                stopping.set()
                total.stop()
                service.wake.set()
                # 로그 출력 또는 개별 자원 정리 실패가 나머지 작업의 정리를 막지 않도록 한다.
                with ExitStack() as shutdown_resources:
                    shutdown_resources.callback(service.stop)
                    shutdown_resources.callback(desk.stop)
                    shutdown_resources.callback(server.server_close)
                    shutdown_resources.callback(events.close)
                    say("리포트 기능 종료 중 · 진행 중인 작업 정리")
            finally:
                # 리소스 정리가 끝날 때까지 종료 신호를 동일하게 처리한다.
                if previous_sigterm is not None:
                    signal.signal(signal.SIGTERM, previous_sigterm)
    if total.cost_usd > 0:
        say(f"모델 비용 합계: {total.cost_usd:.4f}달러")
    say("리포트 기능 종료 완료")


def main() -> int:
    # 터미널이 표시할 수 없는 문자 때문에 작업이 중단되지 않도록 한다.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")
    try:
        shutdown = ShutdownRequest()
        if os.environ.get("LCT_SHUTDOWN_PIPE") == "1":
            watch_shutdown_pipe(shutdown)
        settings.load()
        if not shutdown.is_set():
            run_service(shutdown)
    except KeyboardInterrupt:
        say("리포트 기능 종료")
        return 130
    except (OSError, ValidationError) as e:
        say(f"파일을 읽거나 쓰지 못했습니다.\n{e}", level="error")
        return 1
    except sqlite3.Error as e:
        say(f"저장소(output/reports.sqlite3)를 쓰지 못했습니다. 다른 곳에서 열려 있는지 확인하세요.\n{e}", level="error")
        return 1
    except ReportError as e:
        say(str(e), level="error")
        return 1
    except (LLMError, SearchError, RenderError, SettingError, QuestionsError) as e:
        say(str(e), level="error")
        return NEEDS_SETTING
    except Exception:
        import traceback

        trace = " | ".join(line.strip() for line in traceback.format_exc().splitlines() if line.strip())
        say(f"예기치 않은 오류: {trace}", level="error")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
