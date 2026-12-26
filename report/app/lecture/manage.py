"""새 강의 자료로 초안을 만들고, 담당자가 승인하면 등록한다.

승인 전의 파일은 작업 폴더(output/lectures)에만 저장하며 리포트에 영향을 주지 않는다.
"""

import json
import os
import shutil
import threading
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import BinaryIO, get_args

from pydantic import ValidationError

from app.lecture import context as registered
from app.lecture.context import is_registered, load_context, load_summary, load_text
from app.lecture.deck import DeckError, compare, page_total, pages_in, read_deck
from app.lecture.draft import (
    SavedAnswers,
    Stopped,
    fingerprint,
    make_draft,
    with_revisions,
)
from app.providers.llm import LLM
from app.schemas import DeckDiff, LectureDraft, LectureId, LectureSummary
from app.store import Store

LECTURE_IDS: tuple[LectureId, ...] = get_args(LectureId)
# 강의 자료 파일의 최대 크기(바이트)
MAX_FILE = 300 * 1024 * 1024
# 이전 강의 자료가 이 비율보다 적게 남아 있으면 다른 강의의 파일인지 먼저 확인한다.
MIN_SAME = 0.5


class LectureError(RuntimeError):
    """강의 자료 관리에서 처리할 수 없는 요청의 오류"""


@dataclass
class Job:
    """백그라운드 작업의 상태. 화면에는 log를 표시한다."""

    name: str
    log: list[str] = field(default_factory=list)
    stop: threading.Event = field(default_factory=threading.Event)
    running: bool = True
    error: str = ""


class LectureDesk:
    def __init__(
        self,
        folder: Path,
        store: Store,
        make_llm: Callable[[], LLM],
        fits: Callable[[LectureId, LectureSummary], bool],
        prepare: Callable[[], object] = lambda: None,
    ):
        """prepare는 비용이 발생하기 전에 PDF를 만들 수 있는지 확인한다."""
        self.folder, self.store = folder, store
        self.make_llm, self.fits, self.prepare = make_llm, fits, prepare
        self.jobs: dict[str, Job] = {}
        self.lock = threading.Lock()

    def place(self, lecture_id: str) -> Path:
        if lecture_id not in LECTURE_IDS:
            raise LectureError("없는 강의입니다.")
        return self.folder / lecture_id

    def new_pdf(self, lecture_id: str) -> Path:
        return self.place(lecture_id) / "new.pdf"

    def file_name(self, lecture_id: str) -> str:
        saved = self.place(lecture_id) / "file_name.txt"
        return saved.read_text(encoding="utf-8") if saved.exists() else ""

    def draft(self, lecture_id: str) -> LectureDraft | None:
        path = self.place(lecture_id) / "draft.json"
        if not path.exists():
            return None
        try:
            return LectureDraft.model_validate_json(path.read_bytes())
        except ValidationError:
            # 이전 버전의 형식으로 저장된 초안은 사용하지 않는다.
            return None

    def save_draft(self, draft: LectureDraft) -> None:
        path = self.place(draft.lecture_id) / "draft.json"
        path.write_text(draft.model_dump_json(), encoding="utf-8")

    def to_confirm(self, lecture_id: str) -> DeckDiff | None:
        """다른 강의의 파일일 수 있어 담당자의 확인이 필요한 비교 결과"""
        path = self.place(lecture_id) / "confirm.json"
        return DeckDiff.model_validate_json(path.read_bytes()) if path.exists() else None

    def state(self, lecture_id: str) -> str:
        job = self.jobs.get(lecture_id)
        if job and job.running:
            return "running"
        if self.draft(lecture_id):
            return "ready"
        if self.to_confirm(lecture_id):
            return "confirm"
        if self.new_pdf(lecture_id).exists():
            return "stopped"
        return "registered" if is_registered(lecture_id) else "empty"

    def run(self, lecture_id: str, name: str, work: Callable[[Job], None]) -> None:
        """강의마다 한 번에 하나의 작업만 백그라운드에서 실행한다."""
        claim = f"lecture|{self.folder.resolve()}|{lecture_id}"
        with self.lock:
            current = self.jobs.get(lecture_id)
            if (current and current.running) or not self.store.claim(claim):
                raise LectureError("이 강의에서 하고 있는 일이 있습니다. 끝난 뒤 다시 눌러 주세요.")
            job = self.jobs[lecture_id] = Job(name)

        def body() -> None:
            try:
                with self.store.working(claim):
                    work(job)
            except Stopped:
                job.error = "멈췄습니다. 이어서 하면 지금까지 한 것은 다시 하지 않습니다."
            except Exception as e:  # noqa: BLE001
                # 오류로 종료하지 않고 화면에 이유를 표시한다.
                job.error = str(e) or type(e).__name__
            finally:
                job.running = False

        threading.Thread(target=body, daemon=True).start()

    # 강의 자료 등록과 초안 작성

    def upload(self, lecture_id: str, name: str, source: BinaryIO, size: int) -> None:
        if not 0 < size <= MAX_FILE:
            raise LectureError(f"파일은 {MAX_FILE // 1024 // 1024}MB까지 넣을 수 있습니다.")
        place = self.place(lecture_id)
        if self.state(lecture_id) == "running":
            raise LectureError("이 강의에서 하고 있는 일이 있습니다. 끝난 뒤 다시 넣어 주세요.")
        place.mkdir(parents=True, exist_ok=True)
        part = place / "part.pdf"
        try:
            with part.open("wb") as out:
                left = size
                while left and (chunk := source.read(min(left, 1 << 20))):
                    out.write(chunk)
                    left -= len(chunk)
            if left:
                raise LectureError("파일을 끝까지 받지 못했습니다. 다시 넣어 주세요.")
            # PDF가 아니거나 열 수 없는 파일은 여기서 오류로 처리한다.
            page_total(part)
        except BaseException:
            part.unlink(missing_ok=True)
            raise
        for old in ("draft.json", "confirm.json"):
            (place / old).unlink(missing_ok=True)
        os.replace(part, self.new_pdf(lecture_id))
        (place / "file_name.txt").write_text(name, encoding="utf-8")
        self.start(lecture_id)

    def start(self, lecture_id: str, confirmed: bool = False) -> None:
        if not self.new_pdf(lecture_id).exists():
            raise LectureError("넣은 강의 자료가 없습니다.")
        self.run(lecture_id, "강의 자료 정리", lambda job: self.prepare_draft(lecture_id, job, confirmed))

    def prepare_draft(self, lecture_id: LectureId, job: Job, confirmed: bool) -> None:
        place = self.place(lecture_id)
        (place / "confirm.json").unlink(missing_ok=True)
        self.prepare()

        def check() -> None:
            if job.stop.is_set():
                raise Stopped

        job.log.append("강의 자료를 읽고 있습니다.")
        deck = read_deck(self.new_pdf(lecture_id), check)
        job.log.append(f"{deck.page_count}쪽을 읽었습니다.")
        old = None
        if is_registered(lecture_id):
            path = registered.deck_path(lecture_id)
            if not path.exists():
                raise DeckError(f"비교할 이전 강의 자료가 없습니다. {path} 파일이 있어야 합니다.")
            job.log.append("이전 강의 자료와 비교하고 있습니다.")
            before = read_deck(path, check)
            diff = compare(before, deck, check)
            if diff.is_empty:
                self.discard(lecture_id)
                raise LectureError("등록된 강의 자료와 같은 내용입니다. 바꿀 것이 없습니다.")
            job.log.append(
                f"수정 {len(diff.changed)}쪽, 추가 {len(diff.added)}쪽, 삭제 {len(diff.removed)}쪽, "
                f"번호만 바뀜 {len(diff.shifted)}쪽"
            )
            same = len(diff.pairs) - len(diff.changed)
            if not confirmed and same < before.page_count * MIN_SAME:
                (place / "confirm.json").write_text(diff.model_dump_json(), encoding="utf-8")
                return
            old = (load_context(lecture_id), load_summary(lecture_id), load_text(lecture_id) or before.texts, diff)
        llm = SavedAnswers(self.make_llm() if self.needs_model(old) else NoLLM(), place / "answers", job.stop)
        draft = make_draft(
            lecture_id, self.file_name(lecture_id), deck, llm, job.stop, job.log.append, self.fits, old
        )
        texts = dict(deck.texts)
        # 바뀌지 않은 쪽은 이미 확인한 원문을 유지한다.
        if old:
            changed = set(old[3].changed)
            texts |= {new: old[2][p] for p, new in old[3].pairs.items() if new not in changed and p in old[2]}
        (place / "text.json").write_text(json.dumps(texts, ensure_ascii=False, indent=0), encoding="utf-8")
        self.save_draft(draft)

    def needs_model(self, old: tuple | None) -> bool:
        """쪽 번호만 바뀌었거나 관련 없는 쪽만 빠진 경우에는 모델을 사용하지 않는다."""
        if old is None:
            return True
        context, diff = old[0], old[3]
        used = {p for card in context.items().values() for p in pages_in(card.pages)}
        return bool(diff.changed or diff.added or used & set(diff.removed))

    def halt(self, lecture_id: str) -> None:
        if job := self.jobs.get(lecture_id):
            job.stop.set()

    def discard(self, lecture_id: str) -> None:
        """등록된 강의는 유지하고 새 강의 자료와 초안만 삭제한다."""
        shutil.rmtree(self.place(lecture_id), ignore_errors=True)

    # 초안 승인

    def register(self, draft: LectureDraft) -> None:
        """모든 파일을 준비한 뒤 한 번에 교체하고, 실패하면 이전 상태로 복구한다."""
        lecture_id = draft.lecture_id
        old = load_context(lecture_id) if is_registered(lecture_id) else None
        if fingerprint(old) != draft.base:
            raise LectureError("초안을 만든 뒤에 등록된 강의가 바뀌었습니다. 초안을 버리고 강의 자료를 다시 넣어 주세요.")
        if not draft.context.practices:
            raise LectureError("실습이 하나도 없어 리포트를 만들 수 없습니다. 실습이 있는 강의 자료를 넣어 주세요.")
        context = with_revisions(draft.context, old, draft.items)
        place, target = self.place(lecture_id), registered.LECTURES
        files = {
            # 이미 작업 폴더에 있는 파일은 이동한다.
            f"{lecture_id}.pdf": None,
            f"{lecture_id}_text.json": (place / "text.json").read_text(encoding="utf-8"),
            f"{lecture_id}_summary.json": draft.summary.model_dump_json(indent=2),
            f"{lecture_id}.json": context.model_dump_json(indent=1),
        }
        target.mkdir(parents=True, exist_ok=True)
        for name, content in files.items():
            if content is None:
                shutil.copyfile(self.new_pdf(lecture_id), target / f"{name}.new")
            else:
                (target / f"{name}.new").write_text(content, encoding="utf-8")
        done: list[str] = []
        try:
            for name in files:
                if (target / name).exists():
                    os.replace(target / name, target / f"{name}.old")
                done.append(name)
                os.replace(target / f"{name}.new", target / name)
        except OSError as e:
            for name in done:
                if (target / f"{name}.old").exists():
                    os.replace(target / f"{name}.old", target / name)
                else:
                    (target / name).unlink(missing_ok=True)
            raise LectureError(f"강의 자료를 바꾸지 못했습니다. 다른 프로그램에서 열려 있으면 닫고 다시 눌러 주세요. {e}") from e
        finally:
            for name in files:
                (target / f"{name}.new").unlink(missing_ok=True)
        for name in files:
            (target / f"{name}.old").unlink(missing_ok=True)
        self.discard(lecture_id)


class NoLLM:
    """모델을 호출하지 않아야 하는 작업에 사용한다."""

    model, cost_usd = "", 0.0

    def ask(self, *args, **kwargs):
        raise LectureError("모델 없이 할 수 없는 일입니다.")
