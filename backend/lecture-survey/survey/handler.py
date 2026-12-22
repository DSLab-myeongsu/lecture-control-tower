"""메인 서버가 전달한 단일 요청을 처리하는 포트 없는 설문 어댑터."""

import base64
import io
import json
import re
import sqlite3
import sys
from email.message import Message
from pathlib import Path
from types import SimpleNamespace

from .app import COURSE_BY_SLUG, SurveyHandler
from .database import initialize_database
from .presentation import View

# 프론트엔드 렌더러는 HTTP 어댑터에서만 호출한다.
sys.path.insert(
    0, str(Path(__file__).resolve().parents[3] / "frontend" / "lecture-survey")
)
from renderer import render


def handle(packet):
    database = Path(packet["database"])
    initialize_database(database)
    course = COURSE_BY_SLUG.get(packet.get("course"))
    handler = object.__new__(SurveyHandler)
    handler.server = SimpleNamespace(
        course=course,
        dashboard_mode=course is None,
        frame_ancestors="'self'" if course is None else "'none'",
        connect=lambda: sqlite3.connect(database),
    )
    handler.path = packet["path"]
    handler.headers = Message()
    for key, value in packet["headers"].items():
        handler.headers[key] = value
    handler.rfile = io.BytesIO(base64.b64decode(packet["body"]))
    result = {}

    def send_content(
        body, status=200, content_type="text/html; charset=utf-8", headers=()
    ):
        if isinstance(body, View):
            body = render(body)
        # 생성된 내부 링크만 서비스 경로 아래에 유지한다.
        if content_type.startswith("text/html"):
            if isinstance(body, bytes):
                body = body.decode("utf-8")
            body = re.sub(
                r'((?:href|action)=")(/)(?!/)',
                lambda match: match[1] + packet["prefix"] + "/",
                body,
            )
        if isinstance(body, str):
            body = body.encode("utf-8")
        result.update(
            status=int(status),
            body=base64.b64encode(body).decode("ascii"),
            headers={
                "Content-Type": content_type,
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "Referrer-Policy": "same-origin",
                "Content-Security-Policy": "default-src 'self'; script-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors "
                + handler.server.frame_ancestors,
                **{
                    key: packet["prefix"] + value if key == "Location" else value
                    for key, value in headers
                },
            },
        )

    handler.send_content = send_content
    if packet["method"] == "POST":
        handler.do_POST()
    else:
        handler.do_GET()
    return result


if __name__ == "__main__":
    print(json.dumps(handle(json.load(sys.stdin))))
