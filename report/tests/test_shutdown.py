"""리포트 종료 시 작업과 공유 자원의 소유권 및 정리 순서를 검증한다."""

from contextlib import ExitStack
from pathlib import Path
import threading
import os
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

import cli
from app.intake import Answer, Intake
from app.lecture.manage import LECTURE_IDS, LectureDesk
from app.providers.llm import LLMStop, Meter
from app.schemas import Persona
from app.service import Service
from app.store import Store


class Client:
    def __init__(self, name, order):
        self.name, self.model, self.order = name, "test", order
        self.closed = 0

    def close(self):
        self.closed += 1
        self.order.append(self.name)


class ShutdownTest(unittest.TestCase):
    def test_launcher_pipe_eof_requests_shutdown(self):
        request = cli.ShutdownRequest()
        read_fd, write_fd = os.pipe()
        try:
            watcher = cli.watch_shutdown_pipe(request, read_fd)
            self.assertFalse(request.is_set())
            os.close(write_fd)
            write_fd = None
            watcher.join(2)
            self.assertFalse(watcher.is_alive())
            self.assertTrue(request.is_set())
        finally:
            if write_fd is not None:
                os.close(write_fd)
            os.close(read_fd)

    def exercise_state(self, state, *, http_close_fails=False):
        order, messages, models = [], [], []
        search, reader = Client("search", order), Client("reader", order)
        request = cli.ShutdownRequest()
        started, completed = threading.Event(), threading.Event()
        stop_event = None
        persona = Persona(lecture_id=LECTURE_IDS[0], industry="교육", job="개발", level="중급")

        def make_search(*_args, stopping):
            nonlocal stop_event
            stop_event = stopping
            return search

        def make_model(*_args, **_kwargs):
            model = Client(f"model-{len(models)}", order)
            models.append(model)
            return model

        def make_report(*_args):
            started.set()
            if state == "generating":
                self.assertTrue(stop_event.wait(3))
                self.assertEqual(search.closed, 0)
                self.assertEqual(reader.closed, 0)
                order.append("worker-stopped")
                raise LLMStop("실행을 멈췄습니다.")
            order.append("worker-completed")
            return SimpleNamespace(held=True), True

        def say(text, *_args, **kwargs):
            messages.append((text, kwargs.get("level", "info")))
            if text == "승인을 기다립니다.":
                completed.set()

        class Server:
            def __init__(self, *_args, **_kwargs):
                pass

            def handle_request(self):
                if state == "generating":
                    self.assert_event(started)
                if state == "completed":
                    self.assert_event(completed)
                request.request()

            @staticmethod
            def assert_event(event):
                if not event.wait(3):
                    raise AssertionError("작업이 시작되지 않았습니다.")

            def server_close(self):
                order.append("http")
                if http_close_fails:
                    raise OSError("HTTP cleanup failed")

        with tempfile.TemporaryDirectory() as folder, ExitStack() as mocks:
            root = Path(folder)
            for target, value in {
                "OUTPUT": root, "DATABASE": root / "reports.sqlite3", "SERVER": root,
                "DashboardServer": Server, "say": say, "find_browser": lambda: "browser",
                "read_intake": lambda *_: Intake([] if state == "waiting" else [Answer(persona, "좌석 1")]),
                "search_from_env": make_search, "PageReader": lambda **_: reader,
                "courses": lambda: [],
            }.items():
                mocks.enter_context(patch.object(cli, target, value))
            mocks.enter_context(patch("app.service.courses", return_value=[]))
            mocks.enter_context(patch("app.service.is_registered", return_value=True))
            mocks.enter_context(patch("app.service.get_report", side_effect=make_report))
            mocks.enter_context(patch.object(cli.LLM, "from_env", side_effect=make_model))
            if http_close_fails:
                with self.assertRaisesRegex(OSError, "HTTP cleanup failed"):
                    cli.run_service(request)
            else:
                cli.run_service(request)
        self.assertEqual(search.closed, 1)
        self.assertEqual(reader.closed, 1)
        self.assertTrue(all(model.closed == 1 for model in models))
        self.assertEqual(order[-2:], ["reader", "search"])
        self.assertIn("http", order)
        if state != "waiting":
            self.assertIn("worker-" + ("stopped" if state == "generating" else "completed"), order)
            self.assertEqual(len(models), 4)
        if http_close_fails:
            self.assertNotIn("리포트 기능 종료 완료", [text for text, _ in messages])
        else:
            self.assertEqual(messages[-1][0], "리포트 기능 종료 완료")
        self.assertEqual(sum(text == "리포트 기능 종료 중 · 진행 중인 작업 정리" for text, _ in messages), 1)
        self.assertFalse(any(level in ("warn", "error") for _, level in messages), messages)

    def test_shutdown_while_waiting(self):
        self.exercise_state("waiting")

    def test_shutdown_while_generating(self):
        self.exercise_state("generating")

    def test_shutdown_after_generation(self):
        self.exercise_state("completed")

    def test_http_cleanup_failure_still_stops_workers_and_closes_clients(self):
        self.exercise_state("generating", http_close_fails=True)

    def test_partial_shared_initialization_releases_search(self):
        search = Client("search", [])
        with patch.object(cli, "find_browser"), patch.object(cli.LLM, "from_env", return_value=Client("model", [])), patch.object(cli, "search_from_env", return_value=search), patch.object(cli, "PageReader", side_effect=RuntimeError("reader failure")):
            with self.assertRaisesRegex(RuntimeError, "reader failure"), ExitStack() as resources:
                cli.tool_maker(None, Meter(), resources, threading.Event())
        self.assertEqual(search.closed, 1)

    def test_partial_model_initialization_releases_first_model(self):
        order = []
        shared = Client("search", order)
        reader = Client("reader", order)
        validation = Client("validation", order)
        model = Client("model", order)
        with patch.object(cli, "find_browser"), patch.object(cli, "search_from_env", return_value=shared), patch.object(cli, "PageReader", return_value=reader), patch.object(cli.LLM, "from_env", side_effect=[validation, model, RuntimeError("writer failure")]), ExitStack() as resources:
            make = cli.tool_maker(None, Meter(), resources, threading.Event())
            with self.assertRaisesRegex(RuntimeError, "writer failure"):
                make(lambda _: None)
            self.assertEqual(model.closed, 1)
            self.assertEqual(shared.closed, 0)
        self.assertEqual(shared.closed, 1)
        self.assertEqual(reader.closed, 1)

    def test_queued_pdf_jobs_cancel_without_interrupting_active_job(self):
        service = Service(None, lambda: Intake(), lambda _: None, None, Meter(), 1, lambda *_: None)
        started, release, second = threading.Event(), threading.Event(), threading.Event()

        def active():
            started.set()
            release.wait(3)

        service.queue_pdf(active)
        self.assertTrue(started.wait(2))
        pending = service.pdfs.submit(second.set)
        pending_done = threading.Event()
        pending.add_done_callback(lambda _: pending_done.set())
        shutdown = threading.Thread(target=service.stop)
        shutdown.start()
        try:
            self.assertTrue(service.stopping.wait(2))
            # shutdown(cancel_futures=True)가 대기 작업을 먼저 취소한다.
            self.assertTrue(pending_done.wait(2))
            self.assertTrue(pending.cancelled())
            self.assertTrue(shutdown.is_alive())
        finally:
            release.set()
            shutdown.join(3)
        self.assertFalse(shutdown.is_alive())
        self.assertFalse(second.is_set())

    def test_service_stop_before_start_is_idempotent(self):
        total = Meter()
        service = Service(None, lambda: Intake(), lambda _: None, None, total, 1, lambda *_: None)
        service.stop()
        service.stop()
        self.assertTrue(service.stopping.is_set())
        with self.assertRaises(LLMStop):
            total.check()

    def test_lecture_job_releases_claim_on_stop(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            store = Store(root / "db.sqlite3")
            desk = LectureDesk(root, store, lambda: None, lambda *_: True)
            entered, exited = threading.Event(), threading.Event()

            def work(job):
                entered.set()
                self.assertTrue(job.stop.wait(3))
                exited.set()

            desk.run(LECTURE_IDS[0], "test", work)
            self.assertTrue(entered.wait(2))
            desk.stop()
            self.assertTrue(exited.is_set())
            self.assertFalse(desk.jobs[LECTURE_IDS[0]].running)
            claim = f"lecture|{root.resolve()}|{LECTURE_IDS[0]}"
            self.assertTrue(store.claim(claim))
            store.release(claim)

    def test_meter_retry_wait_is_interruptible(self):
        total = Meter()
        meter = Meter(total=total)
        stopped = threading.Event()

        def wait():
            try:
                meter.wait(30)
            except LLMStop:
                stopped.set()

        worker = threading.Thread(target=wait)
        worker.start()
        total.stop()
        worker.join(2)
        self.assertTrue(stopped.is_set())


if __name__ == "__main__":
    unittest.main()
