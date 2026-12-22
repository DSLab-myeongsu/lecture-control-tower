"""설문 데이터베이스 초기화 및 접수 상태 조회."""

import sqlite3
from contextlib import closing


def evaluation_is_open(db, slug):
    row = db.execute(
        "SELECT is_open FROM evaluation_intake WHERE course = ?", (slug,)
    ).fetchone()
    return row is None or bool(row[0])


def current_survey_round(db, slug):
    row = db.execute(
        "SELECT current_round FROM survey_rounds WHERE course = ?", (slug,)
    ).fetchone()
    return row[0] if row else 1


def initialize_database(database):
    database.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        for table in ("responses", "evaluations"):
            db.execute(f"""
                CREATE TABLE IF NOT EXISTS {table} (
                    submission_id TEXT PRIMARY KEY NOT NULL,
                    course TEXT NOT NULL,
                    submitted_at TEXT NOT NULL,
                    answers TEXT NOT NULL
                )
            """)
            db.execute(f"CREATE INDEX IF NOT EXISTS {table}_course ON {table} (course)")
        columns = {column[1] for column in db.execute("PRAGMA table_info(responses)")}
        if "survey_round" not in columns:
            db.execute(
                "ALTER TABLE responses ADD COLUMN survey_round INTEGER NOT NULL DEFAULT 1"
            )
        db.execute(
            "CREATE INDEX IF NOT EXISTS responses_course_round ON responses (course, survey_round)"
        )
        db.execute("""
            CREATE TABLE IF NOT EXISTS survey_rounds (
                course TEXT PRIMARY KEY NOT NULL,
                current_round INTEGER NOT NULL CHECK (current_round >= 1)
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS evaluation_intake (
                course TEXT PRIMARY KEY NOT NULL,
                is_open INTEGER NOT NULL CHECK (is_open IN (0, 1))
            )
        """)
