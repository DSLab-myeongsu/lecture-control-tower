import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export function transaction(db, callback, mode = "IMMEDIATE") {
  db.exec("BEGIN " + mode);
  try {
    const result = callback();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// 기존 SQLite 스키마 및 응답 데이터를 그대로 사용한다.
export function openSurveyDatabase(databasePath) {
  mkdirSync(dirname(databasePath), { recursive: true });
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    transaction(db, () => {
      for (const table of ["responses", "evaluations"]) {
        db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
          submission_id TEXT PRIMARY KEY NOT NULL, course TEXT NOT NULL,
          submitted_at TEXT NOT NULL, answers TEXT NOT NULL
        ); CREATE INDEX IF NOT EXISTS ${table}_course ON ${table} (course)`);
      }
      if (
        !db
          .prepare("PRAGMA table_info(responses)")
          .all()
          .some((column) => column.name === "survey_round")
      )
        db.exec(
          "ALTER TABLE responses ADD COLUMN survey_round INTEGER NOT NULL DEFAULT 1",
        );
      db.exec(`CREATE INDEX IF NOT EXISTS responses_course_round ON responses (course, survey_round);
      CREATE TABLE IF NOT EXISTS survey_rounds (course TEXT PRIMARY KEY NOT NULL, current_round INTEGER NOT NULL CHECK (current_round >= 1));
      CREATE TABLE IF NOT EXISTS evaluation_intake (course TEXT PRIMARY KEY NOT NULL, is_open INTEGER NOT NULL CHECK (is_open IN (0, 1)))`);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function evaluationIsOpen(db, slug) {
  const row = db
    .prepare("SELECT is_open FROM evaluation_intake WHERE course = ?")
    .get(slug);
  return !row || Boolean(row.is_open);
}

export function currentSurveyRound(db, slug) {
  const statement = db.prepare(
    "SELECT current_round FROM survey_rounds WHERE course = ?",
  );
  statement.setReadBigInts(true);
  return statement.get(slug)?.current_round ?? 1n;
}

export function responseRows(
  db,
  table,
  course,
  { day = null, surveyRound = null } = {},
) {
  if (!["responses", "evaluations"].includes(table))
    throw Error("Invalid survey table");
  let condition = "";
  const values = [course.slug];
  if (day) {
    condition += " AND substr(submitted_at, 1, 10) = ?";
    values.push(day);
  }
  if (surveyRound !== null) {
    condition += " AND survey_round = ?";
    values.push(surveyRound);
  }
  return db
    .prepare(
      `SELECT submitted_at, answers FROM ${table} WHERE course = ?${condition} ORDER BY submitted_at, rowid`,
    )
    .all(...values)
    .map((row) => [row.submitted_at, JSON.parse(row.answers)]);
}
