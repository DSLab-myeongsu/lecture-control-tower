"""실행하는 동안 새 설문을 확인하여 리포트를 만든다.

수강생 정보는 별도로 저장하지 않는다. 다시 시작하면 설문을 처음부터 읽고 완성된 리포트는 재사용한다.
"""

import os
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime

from app.dashboard.server import Notice, Progress
from app.intake import Intake
from app.lecture.context import is_registered, load_context
from app.pipeline import (
    NotEnoughEvidence,
    ReportError,
    Tools,
    approve,
    get_report,
    is_current,
    research_key,
)
from app.providers.llm import LLMStop, Meter
from app.questions import courses, title
from app.report.handout import Handouts
from app.schemas import LectureId, Persona, StoredReport
from app.settings import where
from app.store import Store

# 새 설문은 /wake 신호로 즉시 확인하며, 누락 대비 보조 폴링 간격(초)만 유지한다.
POLL = 15
# 실패한 리포트의 재시도 대기 시간(초). 모두 실패하면 화면에 표시한다.
RETRY_AFTER = (60, 300, 600)

Log = Callable[[str], None]


def group_name(persona: Persona) -> str:
    return " · ".join([*persona.answered, persona.level])


def duration(seconds: float) -> str:
    minutes, rest = divmod(round(seconds), 60)
    return f"{minutes}분 {rest}초" if minutes else f"{rest}초"


class Service:
    def __init__(
        self,
        store: Store,
        read: Callable[[], Intake],
        make_tools: Callable[[Log], Tools],
        handouts: Handouts,
        total: Meter,
        workers: int,
        say: Callable[[str, str], None],
        warn: Callable[[str, str], None] | None = None,
        error: Callable[[str, str], None] | None = None,
        debug: Callable[[str, str], None] | None = None,
        on_change: Callable[..., None] | None = None,
        desk=None,
    ):
        """read는 현재까지 받은 설문을, make_tools는 리포트 생성에 필요한 도구를 반환한다."""
        self.store, self.read, self.make_tools, self.handouts = store, read, make_tools, handouts
        self.desk = desk
        self.total, self.workers, self.say = total, workers, say
        self.warn, self.error, self.debug = warn or say, error or say, debug or say
        self.notify = on_change or (lambda *args, **kwargs: None)
        # 그룹별 수강생. 조교 대시보드와 공유한다.
        self.learners: dict[str, list[str]] = {}
        # 현재까지 받은 설문의 그룹. 먼저 제출한 순서를 유지한다.
        self.personas: dict[str, Persona] = {}
        self.done: set[str] = set()
        # 만들고 있는 그룹과 조사의 key
        self.running: dict[str, str] = {}
        self.tries: dict[str, int] = {}
        self.retry_at: dict[str, float] = {}
        # 재시도 후에도 만들지 못한 그룹과 이유
        self.failed: dict[str, str] = {}
        self.summary_only = self.unread = 0
        self.read_error = self.start_error = ""
        self.lock = threading.RLock()
        self._state_changed = threading.Condition(self.lock)
        self.wake = threading.Event()
        self.stopping = threading.Event()
        self.threads: list[threading.Thread] = []
        # 담당자가 기다리지 않도록 승인한 리포트의 PDF는 백그라운드에서 만든다.
        self.main: threading.Thread | None = None
        self.pdfs = ThreadPoolExecutor(max_workers=1)
        self._last_prune_at = 0.0

    # 설문 확인과 리포트 생성

    def queue_pdf(self, fn: Callable, *args, **kwargs):
        """종료 중이 아닐 때만 PDF 렌더링 작업을 대기열에 등록한다."""
        if self.stopping.is_set():
            return None
        return self.pdfs.submit(fn, *args, **kwargs)

    @staticmethod
    def _retention_days() -> int:
        raw = os.environ.get("RETENTION_DAYS") or os.environ.get("REPORT_RETENTION_DAYS") or "14"
        try:
            return max(1, int(raw))
        except ValueError:
            return 14

    def _prune_if_due(self) -> None:
        if self.store is None:
            return
        now_monotonic = time.monotonic()
        if self._last_prune_at and now_monotonic - self._last_prune_at < 86400:
            return
        self._last_prune_at = now_monotonic
        retention_days = self._retention_days()
        try:
            if hasattr(self.store, "prune_all"):
                self.store.prune_all(retention_days=retention_days)
            else:
                self.store.prune(retention_days=retention_days)
                self.store.prune_stale_drafts(retention_days=retention_days)
                self.store.prune_stale_research(retention_days=retention_days)
        except Exception as e:  # noqa: BLE001
            self.warn(f"저장소 정리 실패: {e or type(e).__name__}")
        try:
            self.handouts.prune(max_age_seconds=retention_days * 24 * 3600, max_reports=200)
        except Exception as e:  # noqa: BLE001
            self.warn(f"배포 PDF 정리 실패: {e or type(e).__name__}")
        if self.desk is not None and hasattr(self.desk, "prune_stopped_drafts"):
            try:
                self.desk.prune_stopped_drafts(max_age_seconds=retention_days * 24 * 3600)
            except Exception as e:  # noqa: BLE001
                self.warn(f"중단 강의 초안 정리 실패: {e or type(e).__name__}")

    def start(self) -> None:
        self._prune_if_due()
        # 강의 자료를 직접 복사한 컴퓨터에서도 요약본을 미리 만든다.
        for lecture_id in filter(is_registered, courses()):
            self.queue_pdf(self.prepare_summary, lecture_id)
        self.main = threading.Thread(target=self.run, daemon=True)
        self.main.start()

    def run(self) -> None:
        while not self.stopping.is_set():
            self.wake.clear()
            self._prune_if_due()
            self.step()
            self.wake.wait(POLL)

    def stop(self) -> None:
        """새 작업을 시작하지 않고, 이미 전송한 요청의 응답만 받은 뒤 종료한다."""
        self.stopping.set()
        self.total.stop()
        self.wake.set()
        with self._state_changed:
            self._state_changed.notify_all()
        main = self.main
        if main is not None and main.is_alive():
            main.join()
        with self.lock:
            threads = list(self.threads)
        for thread in threads:
            while thread.is_alive():
                # Windows에서는 제한 시간이 없는 대기 중에 Ctrl+C를 처리하지 못한다.
                thread.join(0.2)
        self.pdfs.shutdown(wait=True, cancel_futures=True)

    def step(self) -> None:
        """설문을 읽고 새 작업을 시작한다. 어떤 오류가 발생해도 다음 주기에 다시 확인한다."""
        try:
            self.receive(self.read())
        except Exception as e:  # noqa: BLE001
            # 읽기에 실패하면 이전 결과를 유지하고 다음 주기에 다시 읽는다.
            error = str(e) or type(e).__name__
            changed = self.read_error != error
            if not self.read_error:
                self.warn(f"설문을 읽지 못했습니다. 잠시 뒤 다시 읽습니다. {error}", "")
            self.read_error = error
            if changed:
                self.notify("reports", "failed")
        try:
            self.start_waiting()
            if self.start_error:
                self.start_error = ""
                self.notify("reports", "progress")
        except Exception as e:  # noqa: BLE001
            error = str(e) or type(e).__name__
            changed = self.start_error != error
            if not self.start_error:
                self.warn(f"새 리포트를 시작하지 못했습니다. 잠시 뒤 다시 합니다. {error}", "")
            self.start_error = error
            if changed:
                self.notify("reports", "failed")

    def start_waiting(self) -> None:
        """동시 생성 한도 안에서 대기 중인 그룹의 작업을 시작한다."""
        with self.lock:
            self.threads = [t for t in self.threads if t.is_alive()]
            for persona in self.pending():
                if len(self.running) >= self.workers or self.total_reached() or self.stopping.is_set():
                    break
                # 산업과 직무가 같으면 조사를 공유하므로 앞선 작업이 끝난 뒤에 시작한다.
                if research_key(persona) in self.running.values() or self.retry_at.get(persona.group_id, 0) > time.monotonic():
                    continue
                thread = threading.Thread(target=self.make, args=(persona,), daemon=True)
                # 시작하지 못한 작업이 진행 중으로 남지 않도록 시작한 뒤에 기록한다.
                thread.start()
                self.running[persona.group_id] = research_key(persona)
                self.threads.append(thread)
                self.notify("reports", "progress", group=persona.group_id)

    def receive(self, intake: Intake) -> None:
        personas: dict[str, Persona] = {}
        learners: dict[str, list[str]] = {}
        summary_only = 0
        for answer in intake.answers:
            persona = answer.persona
            if not persona.answered:
                summary_only += 1
                continue
            personas.setdefault(persona.group_id, persona)
            learners.setdefault(persona.group_id, []).append(answer.label)
        with self.lock:
            changed = (
                list(personas.keys()) != list(self.personas.keys())
                or learners != self.learners
                or summary_only != self.summary_only
                or intake.unread != self.unread
                or bool(self.read_error)
            )
            for group_id in [g for g in personas if g not in self.personas]:
                self.say(f"새 설문: {learners[group_id][0]}", group_name(personas[group_id]))
            self.personas, self.summary_only, self.unread, self.read_error = personas, summary_only, intake.unread, ""
            self.learners.update(learners)
            for group_id in self.learners.keys() - learners.keys():
                del self.learners[group_id]
            # 이전 수업의 그룹이 다시 나오면 새 자료가 있는지 처음부터 확인한다.
            for group_id in (self.done | self.tries.keys() | self.failed.keys()) - personas.keys():
                self.forget(group_id)
        if changed:
            self.notify("reports", "intake")

    def forget(self, group_id: str) -> None:
        self.done.discard(group_id)
        for kept in (self.tries, self.retry_at, self.failed):
            kept.pop(group_id, None)

    def pending(self) -> list[Persona]:
        """아직 만들지 않은 그룹. 강의 자료를 등록하면 대상에 포함된다."""
        ended = self.done | self.failed.keys() | self.running.keys()
        return [p for g, p in self.personas.items() if g not in ended and is_registered(p.lecture_id)]

    def total_reached(self) -> bool:
        try:
            self.total.check()
        except LLMStop:
            return True
        return False

    def make(self, persona: Persona) -> None:
        group_id, name = persona.group_id, group_name(persona)

        def log(text: str) -> None:
            self.say(text, name)

        error = ""
        blocked = False
        tools = None
        try:
            tools, start = self.make_tools(lambda text: self.debug(text, name)), time.monotonic()
            report, reused = get_report(persona, tools)
            if not reused:
                stages = ", ".join(f"{stage} {duration(t)}" for stage, t in tools.times.items())
                self.debug(f"걸린 시간: {duration(time.monotonic() - start)} ({stages}), 모델 비용: {report.cost_usd:.4f}달러", name)
            log("승인을 기다립니다." if report.held else "바로 내보낼 수 있습니다.")
            if not report.held:
                self.queue_pdf(self.prepare, report)
        except NotEnoughEvidence as e:
            blocked = True
            self.warn(f"근거가 부족해 리포트를 만들지 않았습니다. 이 수강생은 요약본을 받습니다.\n{e}", name)
        except Exception as e:  # noqa: BLE001
            # 리포트 하나의 오류로 나머지 작업을 중단하지 않는다.
            error = str(e) or type(e).__name__
        finally:
            if tools is not None:
                tools.close()
        with self.lock:
            del self.running[group_id]
            if not error:
                self.done.add(group_id)
            elif not self.total_reached():
                # 전체 비용 상한이나 종료 요청에 의한 중단은 실패 횟수에 포함하지 않는다.
                tries = self.tries[group_id] = self.tries.get(group_id, 0) + 1
                if tries > len(RETRY_AFTER):
                    self.failed[group_id] = error
                    self.error(f"여러 번 해도 만들지 못했습니다. {error}", name)
                else:
                    wait = RETRY_AFTER[tries - 1]
                    self.retry_at[group_id] = time.monotonic() + wait
                    self.warn(f"만들지 못해 {wait // 60}분 뒤 다시 합니다. {error}", name)
            self._state_changed.notify_all()
        self.notify("reports", "failed" if (error or blocked) else "completed", group=group_id)
        self.wake.set()

    def prepare(self, report: StoredReport) -> None:
        """내려받을 PDF를 미리 만든다. 실패하면 내려받을 때 다시 만든다."""
        try:
            self.handouts.report(report)
        except Exception as e:  # noqa: BLE001
            self.warn(f"PDF를 미리 만들지 못했습니다. {e or type(e).__name__}", group_name(report.persona))

    def prepare_summary(self, lecture_id: LectureId) -> None:
        try:
            self.handouts.summary(lecture_id)
        except Exception as e:  # noqa: BLE001
            self.warn(f"요약본 PDF를 미리 만들지 못했습니다. {e or type(e).__name__}", title(lecture_id))

    # 조교 대시보드에서 호출하는 작업

    def progress(self) -> Progress:
        with self.lock:
            problems = [
                f"{group_name(self.personas[g])} ({', '.join(self.learners[g])}) 리포트를 만들지 못했습니다. {reason}"
                for g, reason in self.failed.items()
            ]
            cost_warning = ""
            if self.total_reached() and not self.stopping.is_set():
                cost_warning = (
                    f"한 번 켤 때 쓸 수 있는 비용({self.total.limit_usd:g}달러)을 다 써서 새 리포트를 만들지 않습니다. "
                    f"더 만들려면 {where('MAX_TOTAL_USD')}를 올리고 다시 켜 주세요."
                )
            if self.unread:
                problems.append(f"형식이 달라 읽지 못한 설문이 {self.unread}건 있습니다. 이 수강생은 요약본을 받습니다.")
            if self.read_error:
                problems.append(f"설문 파일을 읽지 못하고 있습니다. {self.read_error}")
            if self.start_error:
                problems.append(f"새 리포트를 시작하지 못하고 있습니다. {self.start_error}")
            return Progress(
                making=[group_name(self.personas[g]) for g in self.running if g in self.personas],
                waiting=len(self.pending()),
                summary_only=self.summary_only,
                problems=tuple(problems),
                cost_warning=cost_warning,
            )

    def approve(self, report: StoredReport, seen: datetime) -> Notice:
        approved = approve(report.persona, self.store, seen)
        self.notify("reports", "approved", group=report.group_id)
        self.queue_pdf(self.prepare, approved)
        with self.lock:
            names = list(self.learners.get(report.group_id, []))
        return Notice(
            f"{group_name(report.persona)} 리포트를 승인했습니다.", f"이 리포트를 받는 수강생: {', '.join(names)}" if names else ""
        )

    def refresh(self, lecture_id: str, log: Log) -> None:
        """강의 자료가 바뀐 뒤에도 유지하는 리포트의 PDF를 새 요약과 쪽 번호로 다시 만든다."""
        log("새 강의 자료를 적용했습니다.")
        context = load_context(lecture_id)
        with self.lock:
            active_groups = {gid for gid, names in self.learners.items() if names}
        reports = [r for r in self.store.all_reports() if r.persona.lecture_id == lecture_id and r.group_id in active_groups]
        kept = [r for r in reports if not r.held and is_current(r, context)]
        for report in kept:
            self.prepare(report)
        if kept:
            log(f"승인한 리포트 {len(kept)}종의 PDF를 고쳤습니다.")

    def remake(self, lecture_id: str, log: Log) -> None:
        """강의 자료가 바뀌어 사용할 수 없는 리포트를 다시 만들고 완료될 때까지 기다린다."""
        context = load_context(lecture_id)
        with self.lock:
            old = [
                r.group_id
                for r in self.store.all_reports()
                if r.group_id in self.personas and r.persona.lecture_id == lecture_id and not is_current(r, context)
            ]
            for group_id in old:
                self.forget(group_id)
        if not old:
            return
        self.notify("reports", "progress", lectureId=lecture_id)
        self.wake.set()
        log(f"리포트 {len(old)}종을 다시 만들고 있습니다. 몇 분 걸립니다.")
        while True:
            with self._state_changed:
                waiting = any(g in self.personas and g not in self.done and g not in self.failed for g in old)
                failed = any(g in self.failed for g in old)
                if not waiting:
                    break
                if self.total_reached():
                    raise ReportError("비용 상한에 닿았거나 멈춰서 끝내지 못했습니다.")
                self._state_changed.wait(timeout=1.0)
        if failed:
            raise ReportError("만들지 못한 리포트가 있습니다. 이유는 ‘리포트 승인’에 있습니다.")
        log("다 만들었습니다. ‘리포트 승인’에서 읽고 승인해 주세요.")
