import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createLectureSettings,
  DEFAULT_LECTURE_NAME,
} from "../../src/repositories/lectureSettings.js";
import { loadConfig } from "../../src/config.js";

test("lecture name is read-only and validated", () => {
  assert.equal(createLectureSettings().get().lectureName, DEFAULT_LECTURE_NAME);
  const settings = createLectureSettings("  파이썬 실습  ");
  assert.equal(settings.get().lectureName, "파이썬 실습");
  assert.equal(settings.set, undefined);
  for (const invalid of [
    "",
    " ",
    null,
    "a".repeat(101),
    "a\nb",
    "..",
    "../../escape",
    "a/b",
    "a\\b",
    "CON",
    "NUL.txt",
    "name.",
    "x:y",
  ])
    assert.throws(() => createLectureSettings(invalid));
  assert.equal(
    loadConfig({ STUDENT_ACCESS_CODE: "test", LECTURE_NAME: "데이터 분석" })
      .lectureName,
    "데이터 분석",
  );
});
