import contextlib
import io
import sys
import json
import os
import stat
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from app import console_log
from app.console_log import say


class ConsoleLogTest(unittest.TestCase):
    def tearDown(self):
        console_log.flush_file_logs()
        console_log._archive_indices.clear()
        console_log._file_sizes.clear()
        console_log._recent_console_repeats.clear()
        console_log._recent_file_repeats.clear()
        console_log._file_write_warned = False

    def test_explicit_flush_waits_for_active_background_batch(self):
        started = threading.Event()
        release = threading.Event()
        flushed = threading.Event()
        written = []

        def write_batch(target_file, entries):
            if entries[0]["message"] == "first":
                started.set()
                if not release.wait(3):
                    raise TimeoutError("test batch timeout")
            written.extend(entry["message"] for entry in entries)

        def flush():
            console_log.flush_file_logs()
            flushed.set()

        with patch.object(console_log, "_write_file_records", side_effect=write_batch):
            with console_log._FILE_QUEUE_LOCK:
                console_log._file_queue.append(("test", {"message": "first"}))
            worker = threading.Thread(target=console_log.flush_file_logs)
            worker.start()
            try:
                self.assertTrue(started.wait(3))
                with console_log._FILE_QUEUE_LOCK:
                    console_log._file_queue.append(("test", {"message": "second"}))
                waiting = threading.Thread(target=flush)
                waiting.start()
                self.assertFalse(flushed.wait(0.05))
            finally:
                release.set()
                worker.join(3)
                if "waiting" in locals():
                    waiting.join(3)
            self.assertTrue(flushed.is_set())
        self.assertEqual(written, ["first", "second"])

    def test_text_levels_and_alignment(self):
        output, errors = io.StringIO(), io.StringIO()
        with patch.dict(os.environ, {"LOG_LEVEL": "info", "LOG_VERBOSE": "0", "LOG_COLOR": "never", "LOG_FORMAT": "text"}, clear=True):
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
                say("숨김", level="debug")
                say("실행 중")
                say("실패", level="error")
        self.assertNotIn("숨김", output.getvalue())
        self.assertRegex(output.getvalue(), r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}  INFO   Report {8}실행 중")
        self.assertIn("ERROR  Report", errors.getvalue())

    def test_verbose_json_output(self):
        output = io.StringIO()
        with patch.dict(os.environ, {"LOG_VERBOSE": "1", "LOG_FORMAT": " JSON "}, clear=True):
            with contextlib.redirect_stdout(output):
                say("상세 정보", level="debug")
        entry = json.loads(output.getvalue())
        self.assertEqual(entry["level"], "debug")
        self.assertEqual(entry["module"], "Report")
        self.assertEqual(entry["message"], "상세 정보")

    def test_case_insensitive_color_setting(self):
        output = io.StringIO()
        with patch.dict(os.environ, {"LOG_COLOR": " ALWAYS "}, clear=True):
            with contextlib.redirect_stdout(output):
                say("색상 표시")
        self.assertIn("\x1b[36mINFO \x1b[0m", output.getvalue())


    def test_relay_color_matches_parent_streams(self):
        output, errors = io.StringIO(), io.StringIO()
        settings = {"LCT_RELAY_STDOUT_COLOR": "1", "LCT_RELAY_STDERR_COLOR": "0"}
        with patch.dict(os.environ, settings, clear=True):
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
                say("실행 중")
                say("종료 경고", level="warn")
        self.assertIn("\x1b[36mINFO \x1b[0m", output.getvalue())
        self.assertNotIn("\x1b", errors.getvalue())
        with patch.dict(os.environ, {**settings, "NO_COLOR": ""}, clear=True):
            with contextlib.redirect_stdout(output):
                self.assertFalse(console_log.use_color(output))

    def test_case_insensitive_level_and_verbose_override(self):
        output, errors = io.StringIO(), io.StringIO()
        with patch.dict(os.environ, {"LOG_LEVEL": " WARN ", "LOG_VERBOSE": "0", "LOG_COLOR": "never"}, clear=True):
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(errors):
                say("숨김-디버그", level="debug")
                say("숨김-정보", level="info")
                say("표시-경고", level="warn")
        self.assertEqual(output.getvalue(), "")
        self.assertIn("표시-경고", errors.getvalue())

        output2 = io.StringIO()
        with patch.dict(os.environ, {"LOG_LEVEL": "error", "LOG_VERBOSE": "1", "LOG_COLOR": "never"}, clear=True):
            with contextlib.redirect_stdout(output2):
                say("표시-디버그", level="debug")
                say("표시-정보", level="info")
        self.assertIn("표시-디버그", output2.getvalue())
        self.assertIn("표시-정보", output2.getvalue())


    def test_file_logging_respects_file_level_and_rotates(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "report-runtime.jsonl"
            output = io.StringIO()
            with patch.dict(
                os.environ,
                {
                    "LOG_LEVEL": "error",
                    "FILE_LOG_LEVEL": "info",
                    "LOG_VERBOSE": "0",
                    "LOG_COLOR": "never",
                    "REPORT_LOG_FILE": str(log_path),
                    "LOG_MAX_BYTES": "1024",
                    "LOG_MAX_ARCHIVES": "2",
                },
                clear=True,
            ):
                with contextlib.redirect_stdout(output):
                    say("디버그-제외", level="debug")
                    for index in range(25):
                        say(f"리포트 진행 로그 항목 {index:02d} " + ("x" * 60), level="info")
                console_log.flush_file_logs()
            # 콘솔은 error 레벨이므로 info가 출력되지 않아야 한다.
            self.assertEqual(output.getvalue(), "")
            self.assertTrue(log_path.exists())
            archives = sorted(log_path.parent.glob("report-runtime.*.jsonl"))
            self.assertGreaterEqual(len(archives), 1)
            self.assertLessEqual(len(archives), 2)
            records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
            self.assertTrue(all(r["module"] == "Report" and r["level"] == "info" for r in records))
            self.assertFalse(any("디버그-제외" in r["message"] for r in records))


    def test_lowering_max_archives_prunes_all_excess_archives(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "report-runtime.jsonl"
            for idx in range(1, 6):
                (Path(tmp) / f"report-runtime.{idx:06d}.jsonl").write_text("old\n", encoding="utf-8")
            console_log._archive_indices.pop(str(log_path), None)
            with patch.dict(
                os.environ,
                {
                    "LOG_LEVEL": "error",
                    "FILE_LOG_LEVEL": "info",
                    "LOG_COLOR": "never",
                    "REPORT_LOG_FILE": str(log_path),
                    "LOG_MAX_BYTES": "1024",
                    "LOG_MAX_ARCHIVES": "2",
                },
                clear=True,
            ):
                for index in range(25):
                    say(f"아카이브 축소 확인 로그 {index:02d} " + ("x" * 60), level="info")
                console_log.flush_file_logs()
            archives = sorted(p.name for p in log_path.parent.glob("report-runtime.*.jsonl"))
            self.assertEqual(len(archives), 2)

    def test_file_log_permissions_and_console_repeat_suppression(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "report-runtime.jsonl"
            errors = io.StringIO()
            with patch.dict(
                os.environ,
                {
                    "LOG_LEVEL": "info",
                    "LOG_VERBOSE": "0",
                    "LOG_COLOR": "never",
                    "LOG_FORMAT": "text",
                    "REPORT_LOG_FILE": str(log_path),
                },
                clear=True,
            ):
                with contextlib.redirect_stderr(errors):
                    say("외부 API 일시 오류", level="warn")
                    say("외부 API 일시 오류", level="warn")
                    say("외부 API 일시 오류", level="warn")
            console_log.flush_file_logs()
            # 콘솔과 파일 모두 30초 내 반복 경고를 1회만 기록한다.
            console_lines = [line for line in errors.getvalue().splitlines() if line.strip()]
            self.assertEqual(len(console_lines), 1)
            file_records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
            self.assertEqual(len(file_records), 1)
            if os.name == "posix":
                mode = stat.S_IMODE(log_path.stat().st_mode)
                self.assertEqual(mode, 0o600)



    def test_redacts_query_string_secrets(self) -> None:
        redacted = console_log._redact_secrets(
            "https://api.example.com/v1/search?api_key=secret12345&q=hello&token=abc987654"
        )
        self.assertIn("api_key=[REDACTED]", redacted)
        self.assertIn("token=[REDACTED]", redacted)
        self.assertIn("q=hello", redacted)
        self.assertNotIn("secret12345", redacted)
        self.assertNotIn("abc987654", redacted)

    def test_warns_once_on_file_write_oserror(self) -> None:
        console_log._file_write_warned = False
        stderr = io.StringIO()
        with (
            patch.object(console_log, "_open_private_append", side_effect=OSError("disk full")),
            patch.object(sys, "stderr", stderr),
        ):
            with tempfile.TemporaryDirectory() as tmp:
                bad_path = str(Path(tmp) / "report-runtime.jsonl")
                console_log._write_file_records(bad_path, [{"level": "info", "message": "first"}])
                console_log._write_file_records(bad_path, [{"level": "info", "message": "second"}])
        lines = [line for line in stderr.getvalue().splitlines() if "파일 로그 기록 실패" in line]
        self.assertEqual(len(lines), 1)

    def test_existing_log_file_permissions_tightened_to_0600(self):
        if os.name != "posix":
            self.skipTest("POSIX 권한 검사 전용")
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "report-runtime.jsonl"
            log_path.write_text("", encoding="utf-8")
            os.chmod(log_path, 0o644)
            with patch.dict(
                os.environ,
                {
                    "LOG_LEVEL": "error",
                    "FILE_LOG_LEVEL": "info",
                    "LOG_COLOR": "never",
                    "REPORT_LOG_FILE": str(log_path),
                },
                clear=True,
            ):
                say("권한 보강 확인", level="info")
            console_log.flush_file_logs()
            self.assertEqual(stat.S_IMODE(log_path.stat().st_mode), 0o600)

    def test_query_secret_redaction_preserves_fragment(self):
        output = io.StringIO()
        with patch.dict(os.environ, {"LOG_LEVEL": "info", "LOG_COLOR": "never"}, clear=True):
            with contextlib.redirect_stdout(output):
                say("요청 https://example.com/view?token=secret123#section-1", level="info")
        rendered = output.getvalue()
        self.assertIn("token=[REDACTED]#section-1", rendered)
        self.assertNotIn("secret123", rendered)



    def test_file_log_repeat_emits_dropped_count_and_debug_preserves_all(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "report-runtime.jsonl"
            with patch.dict(
                os.environ,
                {
                    "LOG_LEVEL": "error",
                    "FILE_LOG_LEVEL": "warn",
                    "LOG_COLOR": "never",
                    "REPORT_LOG_FILE": str(log_path),
                },
                clear=True,
            ):
                with patch.object(console_log.time, "monotonic", side_effect=[100.0, 105.0, 110.0, 140.0]):
                    say("반복 경고", level="warn")
                    say("반복 경고", level="warn")
                    say("반복 경고", level="warn")
                    say("반복 경고", level="warn")
            console_log.flush_file_logs()
            records = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line.strip()]
            self.assertEqual(len(records), 2)
            self.assertNotIn("droppedCount", records[0])
            self.assertEqual(records[1]["droppedCount"], 2)

            debug_log = Path(tmp) / "report-debug.jsonl"
            with patch.dict(
                os.environ,
                {
                    "LOG_LEVEL": "error",
                    "FILE_LOG_LEVEL": "debug",
                    "LOG_COLOR": "never",
                    "REPORT_LOG_FILE": str(debug_log),
                },
                clear=True,
            ):
                say("반복 경고", level="warn")
                say("반복 경고", level="warn")
            console_log.flush_file_logs()
            debug_records = [json.loads(line) for line in debug_log.read_text(encoding="utf-8").splitlines() if line.strip()]
            self.assertEqual(len(debug_records), 2)


if __name__ == "__main__":
    unittest.main()
