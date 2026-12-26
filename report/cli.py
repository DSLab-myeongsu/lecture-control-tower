"""리포트 기능을 켠다. 강의 전 설문이 들어올 때마다 리포트를 만들고, 조교 대시보드에 승인할 내용을 제공한다.

python cli.py    끌 때는 Ctrl+C를 누른다.
"""

import os
import sqlite3
import sys
import threading
from collections.abc import Callable
from pathlib import Path

from pydantic import ValidationError

from app import settings
from app.dashboard.server import DashboardServer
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

PRINT_LOCK = threading.Lock()


def say(text: str, name: str = "") -> None:
    """동시에 출력하는 줄이 섞이지 않도록 한 번에 쓰고, 줄마다 대상을 표시한다."""
    lines = [f"[{name}] {line}" if name else line for line in text.splitlines()]
    with PRINT_LOCK:
        print("\n".join(lines), flush=True)


def lecture_llm() -> LLM:
    """한 번에 많은 쪽을 전달하므로 응답을 기다리는 시간을 늘린다."""
    limit = number_setting("MAX_LECTURE_USD", DEFAULT_LECTURE_USD)
    return LLM.from_env(meter=Meter(limit, name="강의 자료를 정리하는 모델 비용"), timeout=600)


def tool_maker(store: Store, total: Meter) -> Callable[[Callable[[str], None]], Tools]:
    """리포트 생성에 필요한 도구를 준비한다. 설정이나 키의 오류는 비용이 발생하기 전에 확인한다."""
    # PDF 생성에 필요한 브라우저를 확인한다.
    find_browser()
    number_setting("MAX_SOURCE_YEARS", MAX_SOURCE_YEARS)
    number_setting("CHECK_DAYS", CHECK_DAYS)
    review_all = switch_setting("REVIEW_ALL", True)
    # 키가 있는지 확인한다.
    LLM.from_env()
    limit = number_setting("MAX_COST_USD", DEFAULT_LIMIT_USD)
    search, reader = search_from_env(say), PageReader()

    def make(log: Callable[[str], None]) -> Tools:
        meter = Meter(limit, total, name="리포트 한 개의 모델 비용")
        llm = LLM.from_env(meter=meter)
        return Tools(
            store=store,
            llm=llm,
            writer=LLM.from_env("WRITE_MODEL", llm.model, meter),
            verifier=LLM.from_env("VERIFY_MODEL", DEFAULT_VERIFIER, meter),
            search=search,
            reader=reader,
            overflowing=overflowing,
            review_all=review_all,
            log=log,
        )

    return make


def run_service() -> None:
    """강의 전 설문을 계속 받아 리포트를 만들고 조교 대시보드의 요청을 처리한다."""
    # 팀의 설문 문항을 읽을 수 있는지 먼저 확인한다.
    courses()
    # 팀 서버는 server 폴더에서 실행되므로 상대 경로도 그 폴더를 기준으로 해석한다.
    database = SERVER / (os.environ.get("SURVEY_DATABASE", "").strip() or TEAM_SURVEY)
    days = max(1, int(number_setting("SURVEY_DAYS", 1)))
    download_days = max(1, int(number_setting("DOWNLOAD_DAYS", 1)))
    parallel = max(1, int(number_setting("PARALLEL", DEFAULT_PARALLEL)))
    total = Meter(number_setting("MAX_TOTAL_USD", DEFAULT_TOTAL_USD), name="이번 실행의 전체 모델 비용")
    store, handouts = Store(DATABASE), Handouts(OUTPUT / "handouts")
    service = Service(
        store, lambda: read_intake(database, days), tool_maker(store, total), handouts, total, parallel, say
    )
    port = int(number_setting("SCREEN_PORT", SCREEN_PORT))
    try:
        server = DashboardServer(
            store,
            service.learners,
            service.approve,
            LectureDesk(OUTPUT / "lectures", store, lecture_llm, summary_fits, find_browser),
            service.refresh,
            service.remake,
            handouts,
            service.progress,
            Downloads(database, store, handouts, download_days, say),
            port,
        )
    except (OSError, OverflowError) as e:
        raise ReportError(
            f"조교 대시보드와 연결할 포트 {port}번을 열지 못했습니다. 리포트 기능이 이미 켜져 있으면 그것을 먼저 끄세요. "
            f"다른 기능이 쓰는 포트이면 {settings.where('SCREEN_PORT')}에 다른 번호를 적으세요.\n{e}"
        ) from e
    say(f"리포트 기능을 켰습니다. 강의 전 설문을 기다립니다: {survey_files(database)[0]}")
    say("조교 대시보드의 '리포트 승인'과 '강의 자료 관리'에서 볼 수 있습니다. 끄려면 Ctrl+C를 누르세요.")
    service.start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        say("멈추는 중입니다. 이미 보낸 요청의 답을 받으면 끝납니다. 바로 끝내려면 Ctrl+C를 한 번 더 누르세요.")
    finally:
        server.server_close()
        service.stop()
        say(f"모델 비용 합계: {total.cost_usd:.4f}달러")


def main() -> int:
    # 터미널이 표시할 수 없는 문자 때문에 작업이 중단되지 않도록 한다.
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="replace")
    settings.load()
    try:
        run_service()
    except KeyboardInterrupt:
        print("멈췄습니다.", file=sys.stderr)
        return 130
    except (OSError, ValidationError) as e:
        print(f"파일을 읽거나 쓰지 못했습니다.\n{e}", file=sys.stderr)
        return 1
    except sqlite3.Error as e:
        print(f"저장소(output/reports.sqlite3)를 쓰지 못했습니다. 다른 곳에서 열려 있는지 확인하세요.\n{e}", file=sys.stderr)
        return 1
    except ReportError as e:
        print(e, file=sys.stderr)
        return 1
    except (LLMError, SearchError, RenderError, SettingError, QuestionsError) as e:
        print(e, file=sys.stderr)
        return NEEDS_SETTING
    return 0


if __name__ == "__main__":
    sys.exit(main())
