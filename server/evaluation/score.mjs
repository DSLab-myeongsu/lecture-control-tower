import { readFile } from "node:fs/promises";
// 사람이 실제 실행 결과를 채점한 JSON만 집계한다. 모의 응답을 실측으로 간주하지 않는다.
const cases = JSON.parse(
  await readFile(new URL("./cases.json", import.meta.url), "utf8"),
);
if (!process.argv[2])
  throw new Error("Usage: node evaluation/score.mjs results.json");
const results = JSON.parse(await readFile(process.argv[2], "utf8"));
if (
  !Array.isArray(results) ||
  results.length !== cases.length ||
  new Set(results.map((row) => row.id)).size !== cases.length
)
  throw new Error("Each case must have exactly one result");
const rows = cases.map((item) => {
  const row = results.find((result) => result.id === item.id);
  if (
    !row ||
    typeof row.approved !== "boolean" ||
    typeof row.correct !== "boolean" ||
    (!row.approved && row.correct) ||
    !Number.isFinite(row.durationMs) ||
    row.durationMs < 0 ||
    !Number.isFinite(row.costUsd) ||
    row.costUsd < 0
  )
    throw new Error(`Invalid result: ${item.id}`);
  return { ...row, shouldAbstain: item.shouldAbstain };
});
const approved = rows.filter((row) => row.approved);
const answerable = rows.filter((row) => !row.shouldAbstain);
console.log(
  JSON.stringify(
    {
      count: rows.length,
      causeAccuracy: answerable.length
        ? answerable.filter((row) => row.approved && row.correct).length /
          answerable.length
        : null,
      falseApprovalRate: approved.length
        ? approved.filter((row) => !row.correct || row.shouldAbstain).length /
          approved.length
        : null,
      abstentionRate: (rows.length - approved.length) / rows.length,
      answerableAbstentionRate: answerable.length
        ? answerable.filter((row) => !row.approved).length / answerable.length
        : null,
      appropriateAbstentionRate: rows.some((row) => row.shouldAbstain)
        ? rows.filter((row) => row.shouldAbstain && !row.approved).length /
          rows.filter((row) => row.shouldAbstain).length
        : null,
      meanDurationMs:
        rows.reduce((sum, row) => sum + row.durationMs, 0) / rows.length,
      meanCostUsd:
        rows.reduce((sum, row) => sum + row.costUsd, 0) / rows.length,
    },
    null,
    2,
  ),
);
