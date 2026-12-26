"""조사 근거와 완성한 리포트를 SQLite에 저장한다. 수강생 정보는 저장하지 않는다."""

import json
import sqlite3
import threading
import uuid
from collections.abc import Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import TypeVar

from pydantic import BaseModel, ValidationError

from app.schemas import Draft, Evidence, ResearchBrief, StoredReport

# 이 시간(초) 동안 갱신되지 않은 작업은 중단된 것으로 판단한다.
CLAIM_AGE = timedelta(minutes=10)
# 작업 중 표시를 갱신하는 간격(초)
RENEW_EVERY = 60

TABLES = """
CREATE TABLE IF NOT EXISTS research (key TEXT PRIMARY KEY, created_at TEXT, brief TEXT, queries TEXT, tries INTEGER, checked_at TEXT);
CREATE TABLE IF NOT EXISTS evidence (key TEXT, evidence_id TEXT, body TEXT, PRIMARY KEY (key, evidence_id));
CREATE TABLE IF NOT EXISTS reports (group_id TEXT PRIMARY KEY, created_at TEXT, body TEXT);
CREATE TABLE IF NOT EXISTS job_evidence (
    job_key TEXT, url TEXT, quote TEXT, created_at TEXT, body TEXT, PRIMARY KEY (job_key, url, quote)
);
CREATE TABLE IF NOT EXISTS blocked (group_id TEXT PRIMARY KEY, blocked_at TEXT, reason TEXT);
CREATE TABLE IF NOT EXISTS drafts (group_id TEXT PRIMARY KEY, key TEXT, body TEXT);
CREATE TABLE IF NOT EXISTS claims (name TEXT PRIMARY KEY, claimed_at TEXT, owner TEXT);
"""


T = TypeVar("T", bound=BaseModel)


@dataclass(frozen=True)
class SavedResearch:
    brief: ResearchBrief
    # 조사를 끝까지 수행한 횟수
    tries: int
    # 새 자료를 마지막으로 확인한 시각
    checked_at: datetime


def now() -> datetime:
    return datetime.now(timezone.utc)


def parse(model: type[T], body: str) -> T | None:
    """이전 버전의 형식으로 저장된 자료는 없는 것으로 처리하여 새로 만든다."""
    try:
        return model.model_validate_json(body)
    except ValidationError:
        return None


class Store:
    def __init__(self, path: Path):
        self._path = path
        self._owner = uuid.uuid4().hex
        path.parent.mkdir(parents=True, exist_ok=True)
        with self._open() as db:
            db.executescript(TABLES)
            if "checked_at" not in [row[1] for row in db.execute("PRAGMA table_info(research)")]:
                # 이전 버전에서 만든 저장소에 새 열을 추가한다.
                db.execute("ALTER TABLE research ADD COLUMN checked_at TEXT")
                db.execute("UPDATE research SET checked_at = created_at")

    def _open(self):
        return closing(sqlite3.connect(self._path, timeout=30, isolation_level=None))

    # 조사. 산업과 직무가 같으면 수준이 달라도 공유한다.

    def load_research(self, key: str) -> SavedResearch | None:
        with self._open() as db:
            row = db.execute("SELECT brief, tries, checked_at FROM research WHERE key = ?", (key,)).fetchone()
        brief = parse(ResearchBrief, row[0]) if row else None
        return SavedResearch(brief, row[1], datetime.fromisoformat(row[2])) if brief else None

    def start_research(self, brief: ResearchBrief) -> None:
        with self._open() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM evidence WHERE key = ?", (brief.key,))
            db.execute("DELETE FROM drafts WHERE key = ?", (brief.key,))
            db.execute(
                "INSERT OR REPLACE INTO research VALUES (?, ?, ?, '[]', 0, ?)",
                (brief.key, now().isoformat(), brief.model_dump_json(), now().isoformat()),
            )
            db.execute("COMMIT")

    def update_research(self, brief: ResearchBrief, queries: list[str]) -> None:
        with self._open() as db:
            db.execute(
                "UPDATE research SET brief = ?, queries = ? WHERE key = ?",
                (brief.model_dump_json(), json.dumps(queries, ensure_ascii=False), brief.key),
            )

    def finish_research(self, key: str) -> None:
        with self._open() as db:
            db.execute(
                "UPDATE research SET tries = tries + 1, checked_at = ? WHERE key = ?", (now().isoformat(), key)
            )

    def mark_checked(self, key: str) -> None:
        with self._open() as db:
            db.execute("UPDATE research SET checked_at = ? WHERE key = ?", (now().isoformat(), key))

    def allow_search(self, key: str) -> None:
        """새 자료가 나왔을 수 있으므로 같은 검색도 다시 허용한다."""
        with self._open() as db:
            db.execute("UPDATE research SET queries = '[]', tries = 0 WHERE key = ?", (key,))

    def load_queries(self, key: str) -> list[str]:
        with self._open() as db:
            row = db.execute("SELECT queries FROM research WHERE key = ?", (key,)).fetchone()
        return json.loads(row[0]) if row else []

    def load_evidence(self, key: str) -> list[Evidence]:
        with self._open() as db:
            rows = db.execute(
                "SELECT body FROM evidence WHERE key = ? ORDER BY evidence_id", (key,)
            ).fetchall()
        return [e for (body,) in rows if (e := parse(Evidence, body))]

    def add_evidence(self, brief: ResearchBrief, evidence: Evidence) -> None:
        """현재 산업의 근거로 저장하고, 다른 산업의 같은 직무에서도 사용하도록 직무 자료에 추가한다."""
        body = evidence.model_dump_json()
        with self._open() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("INSERT INTO evidence VALUES (?, ?, ?)", (brief.key, evidence.evidence_id, body))
            db.execute(
                "INSERT OR IGNORE INTO job_evidence VALUES (?, ?, ?, ?, ?)",
                (brief.job_key, evidence.url, evidence.quote, now().isoformat(), body),
            )
            db.execute("COMMIT")

    def load_job_evidence(self, job_key: str, since: datetime | None = None) -> list[Evidence]:
        """산업과 관계없이 같은 직무에서 모은 근거를 최신순으로 반환한다. since를 지정하면 이후의 근거만 반환한다."""
        with self._open() as db:
            rows = db.execute(
                "SELECT body FROM job_evidence WHERE job_key = ? AND created_at > ? ORDER BY created_at DESC",
                (job_key, since.isoformat() if since else ""),
            ).fetchall()
        return [e for (body,) in rows if (e := parse(Evidence, body))]

    # 리포트. 같은 그룹이면 재사용한다.

    def load_report(self, group_id: str) -> StoredReport | None:
        with self._open() as db:
            row = db.execute("SELECT body FROM reports WHERE group_id = ?", (group_id,)).fetchone()
        return parse(StoredReport, row[0]) if row else None

    def save_report(self, report: StoredReport) -> None:
        """완성한 리포트를 저장하고 작성 중이던 글을 삭제한다."""
        with self._open() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM drafts WHERE group_id = ?", (report.group_id,))
            db.execute("DELETE FROM blocked WHERE group_id = ?", (report.group_id,))
            db.execute(
                "INSERT OR REPLACE INTO reports VALUES (?, ?, ?)",
                (report.group_id, report.created_at.isoformat(), report.model_dump_json()),
            )
            db.execute("COMMIT")

    def all_reports(self) -> list[StoredReport]:
        """오래된 순서로 반환한다."""
        with self._open() as db:
            rows = db.execute("SELECT body FROM reports ORDER BY created_at").fetchall()
        return [r for (body,) in rows if (r := parse(StoredReport, body))]

    def held_reports(self) -> list[StoredReport]:
        return [r for r in self.all_reports() if r.held]

    # 근거가 부족해 만들지 못한 그룹. 수강생 번호는 저장하지 않고 조회할 때 설문과 연결한다.

    def block(self, group_id: str, reason: str) -> None:
        with self._open() as db:
            db.execute(
                "INSERT OR REPLACE INTO blocked VALUES (?, ?, ?)", (group_id, now().isoformat(), reason)
            )

    def blocked_groups(self) -> list[tuple[str, str]]:
        """그룹 이름과 이유"""
        with self._open() as db:
            return db.execute("SELECT group_id, reason FROM blocked ORDER BY blocked_at").fetchall()

    def load_draft(self, group_id: str) -> Draft | None:
        with self._open() as db:
            row = db.execute("SELECT body FROM drafts WHERE group_id = ?", (group_id,)).fetchone()
        return parse(Draft, row[0]) if row else None

    def save_draft(self, key: str, draft: Draft) -> None:
        with self._open() as db:
            db.execute(
                "INSERT OR REPLACE INTO drafts VALUES (?, ?, ?)",
                (draft.report.group_id, key, draft.model_dump_json()),
            )

    # 설문이 동시에 제출되어도 동일한 리포트와 조사는 한 번만 수행한다.

    def claim(self, name: str) -> bool:
        with self._open() as db:
            db.execute(
                "DELETE FROM claims WHERE name = ? AND claimed_at < ?",
                (name, (now() - CLAIM_AGE).isoformat()),
            )
            added = db.execute(
                "INSERT OR IGNORE INTO claims VALUES (?, ?, ?)", (name, now().isoformat(), self._owner)
            )
            return added.rowcount == 1

    def renew(self, name: str) -> None:
        with self._open() as db:
            db.execute(
                "UPDATE claims SET claimed_at = ? WHERE name = ? AND owner = ?",
                (now().isoformat(), name, self._owner),
            )

    @contextmanager
    def working(self, name: str) -> Iterator[None]:
        """claim한 작업을 수행하는 동안 표시를 주기적으로 갱신하고, 종료하면 삭제한다."""
        stop = threading.Event()

        def keep_alive() -> None:
            while not stop.wait(RENEW_EVERY):
                try:
                    self.renew(name)
                except sqlite3.Error:
                    # 갱신에 실패하면 다음 주기에 다시 시도한다.
                    pass

        thread = threading.Thread(target=keep_alive, daemon=True)
        thread.start()
        try:
            yield
        finally:
            stop.set()
            thread.join()
            self.release(name)

    def release(self, name: str) -> None:
        with self._open() as db:
            db.execute("DELETE FROM claims WHERE name = ? AND owner = ?", (name, self._owner))
