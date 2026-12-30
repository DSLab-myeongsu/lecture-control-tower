"""Node 실행 로그와 동일한 형식으로 리포트 콘솔을 출력하고, 운영 환경에서는 회전 JSONL 파일에도 기록한다."""

import atexit
import datetime
import json
import os
import re
import sys
import threading
import time
from collections import deque
from pathlib import Path

LEVELS = {"debug": 10, "info": 20, "warn": 30, "error": 40}
COLORS = {"debug": 90, "info": 36, "warn": 33, "error": 31}
DEFAULT_MAX_BYTES = 10 * 1024 * 1024
DEFAULT_MAX_ARCHIVES = 10
REPEAT_WINDOW_SECONDS = 30.0
MAX_REPEAT_KEYS = 256
PRINT_LOCK = threading.Lock()
FILE_LOCK = threading.Lock()
ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
CONTROL_CHAR_RE = re.compile(r"[\x00-\x09\x0b-\x1f\x7f-\x9f]")
SECRET_ENV_KEYS = ("OPENROUTER_API_KEY", "REPORT_OPENROUTER_API_KEY", "TAVILY_API_KEY", "REPORT_TAVILY_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY")
SECRET_PATTERN_RE = re.compile(
    r"(?i)(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:x-api-key|authorization)\s*[:=]\s*[^\s,;]+|\b(?:sk-or-v1-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|tvly-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}))"
)
QUERY_SECRET_RE = re.compile(r"(?i)([?&](?:api_?key|access_?token|access_?code|token|key|password|secret|cookie|authorization)=)[^&#\s]+")


def _redact_secrets(text: str) -> str:
    redacted = SECRET_PATTERN_RE.sub("[REDACTED]", text)
    redacted = QUERY_SECRET_RE.sub(r"\1[REDACTED]", redacted)
    for key in SECRET_ENV_KEYS:
        secret = os.environ.get(key, "").strip()
        if len(secret) >= 8 and secret in redacted:
            redacted = redacted.replace(secret, "[REDACTED]")
    return redacted

_archive_indices: dict[str, int] = {}
_file_sizes: dict[str, int] = {}
_recent_console_repeats: dict[tuple[str, str], list[float | int]] = {}
_recent_file_repeats: dict[tuple[str, str, str], list[float | int]] = {}
_file_write_warned = False
_ASYNC_FLUSH_INTERVAL_SECONDS = 0.15
_ASYNC_BATCH_SIZE = 64
_MAX_BUFFERED_FILE_ENTRIES = 2048
_FILE_QUEUE_LOCK = threading.Lock()
_FILE_DRAIN_LOCK = threading.Lock()
_FILE_REPEAT_LOCK = threading.Lock()
_win32_vt_cache: dict[int, bool] = {}
_FILE_QUEUE_EVENT = threading.Event()
_file_queue: deque[tuple[str, dict[str, str]]] = deque()
_file_dropped_count = 0
_flush_thread: threading.Thread | None = None


def _drain_file_queue() -> None:
    # 종료 시 호출한 flush도 이전 배치가 디스크에 기록될 때까지 기다린다.
    with _FILE_DRAIN_LOCK:
        _write_pending_file_queue()


def _write_pending_file_queue() -> None:
    global _file_dropped_count
    with _FILE_QUEUE_LOCK:
        if not _file_queue and _file_dropped_count == 0:
            return
        dropped = _file_dropped_count
        _file_dropped_count = 0
        pending = list(_file_queue)
        _file_queue.clear()
    grouped: dict[str, list[dict[str, str]]] = {}
    if dropped > 0 and pending:
        first_log = pending[0][0]
        timestamp = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
        grouped.setdefault(first_log, []).append(
            {
                "timestamp": timestamp,
                "level": "warn",
                "module": "Report",
                "message": f"파일 로그 일부 생략 (droppedCount={dropped})",
            }
        )
    for target_file, entry in pending:
        grouped.setdefault(target_file, []).append(entry)
    for target_file, batch in grouped.items():
        _write_file_records(target_file, batch)


def _file_flush_loop() -> None:
    while True:
        _FILE_QUEUE_EVENT.wait(_ASYNC_FLUSH_INTERVAL_SECONDS)
        _FILE_QUEUE_EVENT.clear()
        _drain_file_queue()


def _ensure_flush_thread() -> None:
    global _flush_thread
    if _flush_thread is not None and _flush_thread.is_alive():
        return
    _flush_thread = threading.Thread(target=_file_flush_loop, name="report-log-flusher", daemon=True)
    _flush_thread.start()


def _enqueue_file_records(log_file: str, entries: list[dict[str, str]]) -> None:
    global _file_dropped_count
    if not entries:
        return
    with _FILE_QUEUE_LOCK:
        for entry in entries:
            if len(_file_queue) >= _MAX_BUFFERED_FILE_ENTRIES:
                _file_queue.popleft()
                _file_dropped_count += 1
            _file_queue.append((log_file, entry))
        should_wake = len(_file_queue) >= _ASYNC_BATCH_SIZE
        _ensure_flush_thread()
    if should_wake:
        _FILE_QUEUE_EVENT.set()


def flush_file_logs() -> None:
    """대기 중인 비동기 파일 로그 배치를 즉시 디스크에 기록한다."""
    _drain_file_queue()


atexit.register(flush_file_logs)


def verbose() -> bool:
    return os.environ.get("LOG_VERBOSE", "").lower() in ("1", "true", "yes")


def _parse_int_env(name: str, default: int, minimum: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value >= minimum else default


def _open_private_append(log_path: Path):
    """운영 환경 파일 로그를 소유자 전용(0o600) 권한으로 연다."""
    if os.name == "posix":
        fd = os.open(str(log_path), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            pass
        return os.fdopen(fd, "a", encoding="utf-8")
    return log_path.open("a", encoding="utf-8")


def _truncate_private(log_path: Path) -> None:
    if os.name == "posix":
        fd = os.open(str(log_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        os.close(fd)
        return
    log_path.write_text("", encoding="utf-8")


def _archive_path(log_path: Path, index: int) -> Path:
    return log_path.with_name(f"{log_path.stem}.{index:06d}{log_path.suffix}")


def _next_archive_index(log_path: Path) -> int:
    key = str(log_path)
    if key in _archive_indices:
        return _archive_indices[key]
    highest = 0
    pattern = re.compile(rf"^{re.escape(log_path.stem)}\.(\d{{6}}){re.escape(log_path.suffix)}$")
    try:
        for entry in log_path.parent.iterdir():
            if match := pattern.match(entry.name):
                highest = max(highest, int(match.group(1)))
    except OSError:
        pass
    _archive_indices[key] = highest
    return highest


def _rotate_log_file(log_path: Path, max_archives: int) -> None:
    pattern = re.compile(rf"^{re.escape(log_path.stem)}\.(\d{{6}}){re.escape(log_path.suffix)}$")
    if max_archives == 0:
        _truncate_private(log_path)
        try:
            for entry in log_path.parent.iterdir():
                if pattern.match(entry.name):
                    entry.unlink(missing_ok=True)
        except OSError:
            pass
        return
    next_idx = _next_archive_index(log_path) + 1
    _archive_indices[str(log_path)] = next_idx
    try:
        log_path.replace(_archive_path(log_path, next_idx))
    except FileNotFoundError:
        pass
    # LOG_MAX_ARCHIVES가 재시작 사이에 줄어든 경우에도 초과 아카이브를 모두 정리한다.
    try:
        archives = sorted(
            (
                (int(match.group(1)), entry)
                for entry in log_path.parent.iterdir()
                if (match := pattern.match(entry.name))
            ),
            key=lambda item: item[0],
        )
        for _, old_entry in archives[:-max_archives]:
            old_entry.unlink(missing_ok=True)
    except OSError:
        pass


def _write_file_records(log_file: str, entries: list[dict[str, str]]) -> None:
    """운영 환경에서 REPORT_LOG_FILE이 설정된 경우 크기 회전 JSONL 파일에 일괄 기록한다."""
    global _file_write_warned
    if not entries:
        return
    with FILE_LOCK:
        try:
            log_path = Path(log_file)
            log_path.parent.mkdir(parents=True, exist_ok=True)
            max_bytes = _parse_int_env("LOG_MAX_BYTES", DEFAULT_MAX_BYTES, 1024)
            max_archives = _parse_int_env("LOG_MAX_ARCHIVES", DEFAULT_MAX_ARCHIVES, 0)
            size_key = str(log_path)
            if size_key not in _file_sizes:
                _file_sizes[size_key] = log_path.stat().st_size if log_path.exists() else 0
            current_bytes = _file_sizes[size_key]
            buffer: list[str] = []
            for entry in entries:
                serialized = json.dumps(entry, ensure_ascii=False) + "\n"
                entry_bytes = len(serialized.encode("utf-8"))
                if current_bytes > 0 and current_bytes + entry_bytes > max_bytes:
                    if buffer:
                        with _open_private_append(log_path) as handle:
                            handle.write("".join(buffer))
                        buffer.clear()
                    _rotate_log_file(log_path, max_archives)
                    current_bytes = 0
                buffer.append(serialized)
                current_bytes += entry_bytes
            if buffer:
                with _open_private_append(log_path) as handle:
                    handle.write("".join(buffer))
            _file_sizes[size_key] = current_bytes
            _file_write_warned = False
        except OSError as error:
            _file_sizes.pop(str(log_path), None)
            # 파일 로그 오류가 리포트 처리나 콘솔 출력을 중단하지 않되, 최초 1회는 stderr로 알린다.
            if not _file_write_warned:
                _file_write_warned = True
                try:
                    print(
                        f"{datetime.datetime.now():%Y-%m-%d %H:%M:%S}  ERROR  {'Report':<12}  파일 로그 기록 실패 ({log_path}): {_redact_secrets(str(error))}",
                        file=sys.stderr,
                        flush=True,
                    )
                except OSError:
                    pass


def use_color(stream) -> bool:
    setting = os.environ.get("LOG_COLOR", "").strip().lower()
    if setting == "never" or "NO_COLOR" in os.environ:
        return False
    # 종료 파이프로 중계되는 출력은 부모 콘솔의 색상 지원 여부를 사용한다.
    relay_key = "LCT_RELAY_STDERR_COLOR" if stream is sys.stderr else "LCT_RELAY_STDOUT_COLOR"
    relay_color = os.environ.get(relay_key)
    if setting != "always":
        if os.environ.get("CI") or os.environ.get("TERM") == "dumb":
            return False
        if not stream.isatty():
            return relay_color == "1"
    if sys.platform == "win32" and stream.isatty():
        # Windows 콘솔에서는 VT 처리가 가능한 경우에만 ANSI 색상을 사용하고 스트림별로 1회만 조회·설정한다.
        fd = stream.fileno()
        cached = _win32_vt_cache.get(fd)
        if cached is not None:
            return cached
        import ctypes
        import msvcrt

        kernel = ctypes.windll.kernel32
        handle = ctypes.c_void_p(msvcrt.get_osfhandle(fd))
        mode = ctypes.c_uint()
        enabled = bool(kernel.GetConsoleMode(handle, ctypes.byref(mode)) and kernel.SetConsoleMode(handle, mode.value | 4))
        _win32_vt_cache[fd] = enabled
        return enabled
    return True


def _deduplicate_console_line(level: str, message: str) -> tuple[bool, str]:
    """동일한 경고·오류의 반복 콘솔 출력을 30초 단위로 억제한다."""
    key = (level, message)
    now = time.monotonic()
    previous = _recent_console_repeats.get(key)
    if previous is not None and (now - float(previous[0])) < REPEAT_WINDOW_SECONDS:
        previous[1] = int(previous[1]) + 1
        return False, ""
    suffix = f" · 반복 {int(previous[1])}회 생략" if previous and int(previous[1]) > 0 else ""
    _recent_console_repeats.pop(key, None)
    _recent_console_repeats[key] = [now, 0]
    if len(_recent_console_repeats) > MAX_REPEAT_KEYS:
        _recent_console_repeats.pop(next(iter(_recent_console_repeats)))
    return True, suffix


def _deduplicate_file_entry(log_file: str, level: str, message: str) -> tuple[bool, int]:
    """동일한 경고·오류의 반복 파일 로그 기록을 30초 단위로 억제하고 생략 건수를 반환한다."""
    key = (log_file, level, message)
    now = time.monotonic()
    with _FILE_REPEAT_LOCK:
        previous = _recent_file_repeats.get(key)
        if previous is not None and (now - float(previous[0])) < REPEAT_WINDOW_SECONDS:
            previous[1] = int(previous[1]) + 1
            return False, 0
        dropped = int(previous[1]) if previous and int(previous[1]) > 0 else 0
        _recent_file_repeats.pop(key, None)
        _recent_file_repeats[key] = [now, 0]
        if len(_recent_file_repeats) > MAX_REPEAT_KEYS:
            _recent_file_repeats.pop(next(iter(_recent_file_repeats)))
        return True, dropped


def say(text: str, name: str = "", *, level: str = "info") -> None:
    normalized_level = level if level in LEVELS else "info"
    configured = os.environ.get("LOG_LEVEL", "info").strip().lower()
    is_verbose = verbose()
    console_threshold = LEVELS["debug"] if is_verbose else LEVELS.get(configured, 20)
    emit_console = LEVELS[normalized_level] >= console_threshold

    log_file = os.environ.get("REPORT_LOG_FILE", "").strip()
    file_configured = (os.environ.get("FILE_LOG_LEVEL") or configured or "info").strip().lower()
    file_threshold = LEVELS.get(file_configured, 20)
    emit_file = bool(log_file) and LEVELS[normalized_level] >= file_threshold

    if not emit_console and not emit_file:
        return

    stream = sys.stderr if normalized_level in ("warn", "error") else sys.stdout
    is_json = os.environ.get("LOG_FORMAT", "").strip().lower() == "json"
    label = normalized_level.upper().ljust(5)
    if emit_console and not is_json and use_color(stream):
        label = f"\x1b[{COLORS[normalized_level]}m{label}\x1b[0m"
    message = f"[{name}] {text}" if name else text
    message = message.replace("\r\n", "\n").replace("\r", "\n")
    message = ANSI_ESCAPE_RE.sub("", message)
    message = CONTROL_CHAR_RE.sub(" ", message)
    message = _redact_secrets(message)

    lines = [line.strip() for line in message.splitlines() if line.strip()]
    if not lines:
        return

    timestamp = datetime.datetime.now(datetime.timezone.utc)
    iso_ts = timestamp.isoformat().replace("+00:00", "Z")
    local_ts = f"{timestamp.astimezone():%Y-%m-%d %H:%M:%S}"
    file_entries: list[dict[str, str | int]] = []

    def _append_file_entry(stripped: str) -> None:
        file_entry: dict[str, str | int] = {
            "timestamp": iso_ts,
            "level": normalized_level,
            "module": "Report",
            "message": stripped,
        }
        if file_configured != "debug" and normalized_level in ("warn", "error"):
            should_write, dropped = _deduplicate_file_entry(log_file, normalized_level, stripped)
            if not should_write:
                return
            if dropped > 0:
                file_entry["droppedCount"] = dropped
        file_entries.append(file_entry)

    if emit_console:
        with PRINT_LOCK:
            for stripped in lines:
                entry = {
                    "timestamp": iso_ts,
                    "level": normalized_level,
                    "module": "Report",
                    "message": stripped,
                }
                if emit_file:
                    _append_file_entry(stripped)
                if is_json:
                    print(json.dumps(entry, ensure_ascii=False), file=stream, flush=True)
                else:
                    suffix = ""
                    if not is_verbose and normalized_level in ("warn", "error"):
                        should_emit, suffix = _deduplicate_console_line(normalized_level, stripped)
                        if not should_emit:
                            continue
                    output = f"{local_ts}  {label}  {'Report':<12}  {stripped}{suffix}"
                    print(output, file=stream, flush=True)
    elif emit_file:
        for stripped in lines:
            _append_file_entry(stripped)

    if file_entries:
        _enqueue_file_records(log_file, file_entries)
