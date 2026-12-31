"""실시간 리포트 이벤트 브로드캐스트와 대시보드 /events·/wake 엔드포인트를 검증한다."""

from __future__ import annotations

from contextlib import contextmanager, redirect_stderr
from http.client import HTTPConnection
import io
import json
from pathlib import Path
import socket
import tempfile
import threading
import unittest

from app.dashboard.server import DashboardServer, Progress, ReportEvents, _is_client_disconnect
from app.lecture.manage import LECTURE_IDS, LectureDesk, _ObservedLog


class ReportEventsTest(unittest.TestCase):
    def test_emit_wait_next_catchup_and_close(self) -> None:
        events = ReportEvents()
        events.emit("reports", "progress", group="g1")
        events.emit("lectures", "completed", lectureId="lec-1")
        self.assertEqual(events.current_seq(), 2)

        seq, items, closed = events.wait_next(last_seq=1, timeout=0.1)
        self.assertEqual(seq, 2)
        self.assertFalse(closed)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["scope"], "lectures")
        self.assertEqual(items[0]["lectureId"], "lec-1")

        # 종료 신호를 보내면 대기 중인 구독자가 즉시 종료 상태를 받는다.
        events.close()
        _, empty, closed = events.wait_next(last_seq=2, timeout=0.1)
        self.assertTrue(closed)
        self.assertEqual(empty, [])

    def _make_server(
        self,
        root: str,
        *,
        events: ReportEvents | None = None,
        wake=None,
    ) -> DashboardServer:
        desk = LectureDesk(
            Path(root),
            store=None,
            make_llm=lambda: None,
            fits=lambda *_: True,
            on_change=events.emit if events else None,
        )
        kwargs = {
            "store": None,
            "learners": {},
            "approve": lambda *_: None,
            "desk": desk,
            "refresh": lambda *_: None,
            "remake": lambda *_: None,
            "handouts": None,
            "progress": lambda: Progress(making=[]),
            "downloads": None,
            "port": 0,
        }
        if events is not None:
            kwargs["events"] = events
        if wake is not None:
            kwargs["wake"] = wake
        return DashboardServer(**kwargs)

    @contextmanager
    def _running_server(self, *, events=None, wake=None):
        with tempfile.TemporaryDirectory() as root:
            server = self._make_server(root, events=events, wake=wake)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                yield server, server.server_port
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=2)

    def test_dashboard_events_sse_and_wake_endpoint(self) -> None:
        events = ReportEvents()
        woken = threading.Event()
        with self._running_server(events=events, wake=woken.set) as (_, port):
            # /wake 호출이 대기 루프를 깨운다.
            wake_conn = HTTPConnection("127.0.0.1", port, timeout=5)
            wake_conn.request("POST", "/wake")
            wake_resp = wake_conn.getresponse()
            self.assertEqual(wake_resp.status, 200)
            self.assertTrue(woken.is_set())
            wake_conn.close()

            # /events SSE 연결 후 발행된 이벤트를 즉시 수신한다.
            sse_conn = HTTPConnection("127.0.0.1", port, timeout=5)
            sse_conn.request("GET", "/events")
            sse_resp = sse_conn.getresponse()
            self.assertEqual(sse_resp.status, 200)
            self.assertIn("text/event-stream", sse_resp.getheader("Content-Type", ""))
            connected_line = sse_resp.fp.readline().decode("utf-8").strip()
            self.assertEqual(connected_line, ": connected")
            sse_resp.fp.readline()

            events.emit("reports", "completed", group="grp-1")
            data_line = sse_resp.fp.readline().decode("utf-8").strip()
            self.assertTrue(data_line.startswith("data: "))
            payload = json.loads(data_line[len("data: "):])
            self.assertEqual(payload["scope"], "reports")
            self.assertEqual(payload["reason"], "completed")
            self.assertEqual(payload["group"], "grp-1")
            sse_conn.close()

    def test_observed_log_and_discard_emit_change_events(self) -> None:
        calls = []
        log = _ObservedLog(lambda: calls.append("progress"))
        log.append("단계 1")
        self.assertEqual(calls, ["progress"])

        emitted = []
        lecture_id = LECTURE_IDS[0]
        with tempfile.TemporaryDirectory() as root:
            desk = LectureDesk(
                Path(root),
                store=None,
                make_llm=lambda: None,
                fits=lambda *_: True,
                on_change=lambda *a, **kw: emitted.append((a, kw)),
            )
            desk.discard(lecture_id)
        self.assertTrue(
            any(
                args == ("lectures", "updated") and kwargs.get("lectureId") == lecture_id
                for args, kwargs in emitted
            )
        )


    def test_client_disconnect_detection_and_handle_error(self) -> None:
        self.assertTrue(_is_client_disconnect(ConnectionAbortedError("aborted")))
        self.assertTrue(_is_client_disconnect(ConnectionResetError("reset")))
        self.assertTrue(_is_client_disconnect(BrokenPipeError("pipe")))
        win_abort = OSError("software caused connection abort")
        win_abort.winerror = 10053
        self.assertTrue(_is_client_disconnect(win_abort))
        self.assertFalse(_is_client_disconnect(RuntimeError("real server bug")))
        self.assertFalse(_is_client_disconnect(OSError(2, "no such file")))

        with tempfile.TemporaryDirectory() as root:
            server = self._make_server(root)
            try:
                # 클라이언트 연결 중단 예외는 traceback을 출력하지 않는다.
                abort_err = io.StringIO()
                with redirect_stderr(abort_err):
                    try:
                        raise ConnectionAbortedError("[WinError 10053] aborted")
                    except ConnectionAbortedError:
                        server.handle_error(None, ("127.0.0.1", 12345))
                self.assertEqual(abort_err.getvalue(), "")

                # 실제 서버 오류는 traceback이 유지된다.
                real_err = io.StringIO()
                with redirect_stderr(real_err):
                    try:
                        raise RuntimeError("unexpected failure")
                    except RuntimeError:
                        server.handle_error(None, ("127.0.0.1", 12345))
                self.assertIn("RuntimeError: unexpected failure", real_err.getvalue())
            finally:
                server.server_close()

    def test_malformed_json_post_returns_400(self) -> None:
        events = ReportEvents()
        with self._running_server(events=events) as (_, port):
            for path, payload in (
                ("/approve", b"[]"),
                ("/approve", b"{}"),
                ("/approve-all", b'{"reports": "bad"}'),
                ("/lecture/approve", b"{}"),
            ):
                conn = HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request(
                    "POST",
                    path,
                    body=payload,
                    headers={"Content-Type": "application/json"},
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 400, f"Expected 400 for {path} {payload!r}")
                resp.read()
                conn.close()

    def test_abrupt_socket_close_produces_no_traceback_and_keeps_server_alive(self) -> None:
        events = ReportEvents()
        stderr_buf = io.StringIO()
        with redirect_stderr(stderr_buf):
            with self._running_server(events=events) as (_, port):
                # 요청 전송 직후 소켓을 강제 종료(RST 유사)해도 서버가 traceback 없이 계속 동작한다.
                raw = socket.create_connection(("127.0.0.1", port), timeout=5)
                raw.sendall(f"GET /events HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n".encode())
                raw.close()

                # 이후 정상 요청은 계속 처리된다.
                conn = HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request("POST", "/wake")
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                conn.close()
        self.assertEqual(stderr_buf.getvalue(), "")


    def test_lecture_upload_sanitizes_windows_path_and_control_chars_in_x_name(self) -> None:
        events = ReportEvents()
        captured: list[str] = []
        with self._running_server(events=events) as (server, port):
            server.desk.upload = lambda lecture_id, name, stream, size: (
                stream.read(size),
                captured.append(name),
            )
            for raw_header, expected in (
                ("..%5C..%5Cevil%00.pdf", "evil.pdf"),
                ("..%2F..", "강의 자료.pdf"),
            ):
                conn = HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request(
                    "POST",
                    "/lecture/upload?lecture=agent",
                    body=b"%PDF-1.4",
                    headers={"X-Name": raw_header},
                )
                resp = conn.getresponse()
                self.assertEqual(resp.status, 200)
                resp.read()
                conn.close()
        self.assertEqual(captured, ["evil.pdf", "강의 자료.pdf"])


if __name__ == "__main__":
    unittest.main()
