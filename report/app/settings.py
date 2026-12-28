"""팀 서비스와 함께 쓰는 server/.env에서 리포트 설정을 읽는다.

팀 설정과 구분하기 위해 이름 앞에 REPORT_를 붙인다. (예: REPORT_PARALLEL)
팀 서비스의 다른 설정과 접속 코드는 읽지 않는다.
"""

import os
from pathlib import Path

from dotenv import dotenv_values

FILE = Path(__file__).parents[2] / "server/.env"
PREFIX = "REPORT_"
# REPORT_ 없이도 읽는 설정
SHARED = ("OPENROUTER_API_KEY", "TAVILY_API_KEY", "SURVEY_DATABASE")
NAMES = (
    *SHARED,
    "LLM_MODEL",
    "WRITE_MODEL",
    "VERIFY_MODEL",
    "MAX_COST_USD",
    "MAX_TOTAL_USD",
    "MAX_LECTURE_USD",
    "PARALLEL",
    "SURVEY_DAYS",
    "DOWNLOAD_DAYS",
    "RETENTION_DAYS",
    "MAX_SOURCE_YEARS",
    "CHECK_DAYS",
    "REVIEW_ALL",
    "BROWSER_PATH",
    "SCREEN_PORT",
)

# REPORT_를 붙여 적은 설정
_prefixed: set[str] = set()


def load(file: Path = FILE) -> None:
    """설정을 환경 변수에 등록한다. 기존 환경 변수보다 파일에 적은 리포트 설정을 우선한다."""
    _prefixed.clear()
    # 메모장이 파일 앞에 추가하는 BOM도 처리한다.
    values = dotenv_values(file, interpolate=False, encoding="utf-8-sig") if file.is_file() else {}
    for key in (
        "LOG_LEVEL",
        "LOG_FORMAT",
        "LOG_VERBOSE",
        "LOG_COLOR",
        "FILE_LOG_LEVEL",
        "LOG_MAX_BYTES",
        "LOG_MAX_ARCHIVES",
    ):
        if value := values.get(key):
            os.environ.setdefault(key, value)
    for name in NAMES:
        if value := (values.get(PREFIX + name) or "").strip():
            _prefixed.add(name)
            os.environ[name] = value
        elif value := (os.environ.get(PREFIX + name) or "").strip():
            _prefixed.add(name)
            os.environ[name] = value
        elif name in SHARED and not os.environ.get(name) and (value := (values.get(name) or "").strip()):
            os.environ[name] = value


def where(name: str) -> str:
    """안내 문구에 표시할 설정의 위치"""
    return f"server/.env의 {name if name in SHARED and name not in _prefixed else PREFIX + name}"
