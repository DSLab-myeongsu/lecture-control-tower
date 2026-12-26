"""실행하는 동안 새 설문을 확인하여 리포트를 만든다.

수강생 정보는 별도로 저장하지 않는다. 다시 시작하면 설문을 처음부터 읽고 완성된 리포트는 재사용한다.
"""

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

# 새 설문을 확인하는 간격(초)
POLL = 3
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
    ):
        """read는 현재까지 받은 설문을, make_tools는 리포트 생성에 필요한 도구를 반환한다."""
        self.store, self.read, self.make_tools, self.handouts = store, read, make_tools, handouts
        self.total, self.workers, self.say = total, workers, say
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
        self.wake = threading.Event()
        self.stopping = threading.Event()
        self.threads: list[threading.Thread] = []
        # 담당자가 기다리지 않도록 승인한 리포트의 PDF는 백그라운드에서 만든다.
        self.pdfs = ThreadPoolExecutor(max_workers=1)

    # 설문 확인과 리포트 생성

    def start(self) -> None:
        # 강의 자료를 직접 복사한 컴퓨터에서도 요약본을 미리 만든다.
        for lecture_id in filter(is_registered, courses()):
            self.pdfs.submit(self.prepare_summary, lecture_id)
        self.main = threading.Thread(target=self.run, daemon=True)
        self.main.start()

    def run(self) -> None:
        while not self.stopping.is_set():
            self.wake.clear()
            self.step()
            self.wake.wait(POLL)

    def stop(self) -> None:
        """새 작업을 시작하지 않고, 이미 전송한 요청의 응답만 받은 뒤 종료한다."""
        self.stopping.set()
        self.total.stop()
        self.wake.set()
        self.main.join()
        for thread in self.threads:
            while thread.is_alive():
                # Windows에서는 제한 시간이 없는 대기 중에 Ctrl+C를 처리하지 못한다.
                thread.join(0.2)
        self.pdfs.shutdown()

    def step(self) -> None:
        """설문을 읽고 새 작업을 시작한다. 어떤 오류가 발생해도 다음 주기에 다시 확인한다."""
        try:
            self.receive(self.read())
        except Exception as e:  # noqa: BLE001
            # 읽기에 실패하면 이전 결과를 유지하고 다음 주기에 다시 읽는다.
            error = str(e) or type(e).__name__
            if not self.read_error:
                self.say(f"설문을 읽지 못했습니다. 잠시 뒤 다시 읽습니다. {error}", "")
            self.read_error = error
        try:
            self.start_waiting()
            self.start_error = ""
        except Exception as e:  # noqa: BLE001
            error = str(e) or type(e).__name__
            if not self.start_error:
                self.say(f"새 리포트를 시작하지 못했습니다. 잠시 뒤 다시 합니다. {error}", "")
            self.start_error = error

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
            for group_id in [g for g in personas if g not in self.personas]:
                self.say(f"새 설문: {learners[group_id][0]}", group_name(personas[group_id]))
            self.personas, self.summary_only, self.unread, self.read_error = personas, summary_only, intake.unread, ""
            self.learners.update(learners)
            for group_id in self.learners.keys() - learners.keys():
                del self.learners[group_id]
            # 이전 수업의 그룹이 다시 나오면 새 자료가 있는지 처음부터 확인한다.
            for group_id in (self.done | self.tries.keys() | self.failed.keys()) - personas.keys():
                self.forget(group_id)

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
        try:
            tools, start = self.make_tools(log), time.monotonic()
            report, reused = get_report(persona, tools)
            if not reused:
                stages = ", ".join(f"{stage} {duration(t)}" for stage, t in tools.times.items())
                log(f"걸린 시간: {duration(time.monotonic() - start)} ({stages}), 모델 비용: {report.cost_usd:.4f}달러")
            log("승인을 기다립니다." if report.held else "바로 내보낼 수 있습니다.")
            if not report.held:
                self.pdfs.submit(self.prepare, report)
        except NotEnoughEvidence as e:
            log(f"근거가 부족해 리포트를 만들지 않았습니다. 이 수강생은 요약본을 받습니다.\n{e}")
        except Exception as e:  # noqa: BLE001
            # 리포트 하나의 오류로 나머지 작업을 중단하지 않는다.
            error = str(e) or type(e).__name__
        with self.lock:
            del self.running[group_id]
            if not error:
                self.done.add(group_id)
            elif not self.total_reached():
                # 전체 비용 상한이나 종료 요청에 의한 중단은 실패 횟수에 포함하지 않는다.
                tries = self.tries[group_id] = self.tries.get(group_id, 0) + 1
                if tries > len(RETRY_AFTER):
                    self.failed[group_id] = error
                    log(f"여러 번 해도 만들지 못했습니다. {error}")
                else:
                    wait = RETRY_AFTER[tries - 1]
                    self.retry_at[group_id] = time.monotonic() + wait
                    log(f"만들지 못해 {wait // 60}분 뒤 다시 합니다. {error}")
        self.wake.set()

    def prepare(self, report: StoredReport) -> None:
        """내려받을 PDF를 미리 만든다. 실패하면 내려받을 때 다시 만든다."""
        try:
            self.handouts.report(report)
        except Exception as e:  # noqa: BLE001
            self.say(f"PDF를 미리 만들지 못했습니다. {e or type(e).__name__}", group_name(report.persona))

    def prepare_summary(self, lecture_id: LectureId) -> None:
        try:
            self.handouts.summary(lecture_id)
        except Exception as e:  # noqa: BLE001
            self.say(f"요약본 PDF를 미리 만들지 못했습니다. {e or type(e).__name__}", title(lecture_id))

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
        self.pdfs.submit(self.prepare, approved)
        names = self.learners.get(report.group_id, [])
        return Notice(
            f"{group_name(report.persona)} 리포트를 승인했습니다.", f"이 리포트를 받는 수강생: {', '.join(names)}" if names else ""
        )

    def refresh(self, lecture_id: str, log: Log) -> None:
        """강의 자료가 바뀐 뒤에도 유지하는 리포트의 PDF를 새 요약과 쪽 번호로 다시 만든다."""
        log("새 강의 자료를 적용했습니다.")
        context = load_context(lecture_id)
        reports = [r for r in self.store.all_reports() if r.persona.lecture_id == lecture_id and self.learners.get(r.group_id)]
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
        self.wake.set()
        log(f"리포트 {len(old)}종을 다시 만들고 있습니다. 몇 분 걸립니다.")
        while any(g in self.personas and g not in self.done and g not in self.failed for g in old):
            if self.total_reached():
                raise ReportError("비용 상한에 닿았거나 멈춰서 끝내지 못했습니다.")
            time.sleep(1)
        if any(g in self.failed for g in old):
            raise ReportError("만들지 못한 리포트가 있습니다. 이유는 ‘리포트 승인’에 있습니다.")
        log("다 만들었습니다. ‘리포트 승인’에서 읽고 승인해 주세요.")
