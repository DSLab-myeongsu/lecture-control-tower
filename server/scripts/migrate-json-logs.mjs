import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  readJsonRecords,
  writeJsonRecords,
} from "../src/logging/jsonJournal.js";

// 서버를 종료한 상태에서 실행한다. 변환 결과를 검증하며 기존 원본은 보존한다.
const root = process.argv[2]
  ? resolve(process.argv[2])
  : fileURLToPath(new URL("../data", import.meta.url));
let convertedCount = 0;
function migrate(directory) {
  for (const item of readdirSync(directory, { withFileTypes: true })) {
    if (item.isSymbolicLink()) continue;
    const source = join(directory, item.name);
    if (item.isDirectory()) {
      migrate(source);
      continue;
    }
    if (
      !item.isFile() ||
      !/^(activity|runtime(?:\.\d+)?|requests|responses|help-requests|questions)\.json$/.test(
        item.name,
      )
    )
      continue;
    const target = source.replace(/\.json$/, ".jsonl");
    const records =
      item.name === "questions.json"
        ? (() => {
            const saved = JSON.parse(readFileSync(source, "utf8"));
            return saved.questions.map((question) => ({
              lectureId: saved.lectureId,
              runId: saved.runId,
              question,
            }));
          })()
        : item.name === "help-requests.json"
          ? readJsonRecords(source).slice().reverse()
          : readJsonRecords(source);
    if (
      existsSync(target) &&
      !isDeepStrictEqual(readJsonRecords(target), records)
    ) {
      throw new Error(
        `기존 JSON 파일과 내용이 달라 변환을 중단합니다: ${target}`,
      );
    }
    if (!existsSync(target)) writeJsonRecords(target, records);
    if (!isDeepStrictEqual(readJsonRecords(target), records))
      throw new Error(`변환 검증 실패: ${target}`);

    convertedCount++;
  }
}
migrate(root);
console.log(
  JSON.stringify(
    { event: "jsonl_log_migration_completed", convertedCount },
    null,
    2,
  ),
);
