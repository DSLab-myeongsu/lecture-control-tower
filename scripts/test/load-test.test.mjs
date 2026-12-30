import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOptions } from "../load-test/options.mjs";
import { Metrics } from "../load-test/metrics.mjs";
import { createStudents, createWorkspace } from "../load-test/workload.mjs";

test("부하 유형별 기본값과 명시 옵션을 검증한다", () => {
  assert.equal(parseOptions([]).profile, "normal");
  assert.equal(parseOptions(["--profile", "spike"]).ramp, 0);
  assert.equal(parseOptions(["--profile", "soak"]).diagnosisEvery, 300);
  const options = parseOptions([
    "--mode",
    "both",
    "--students",
    "2",
    "--duration",
    "5",
    "--files",
    "2002",
    "--file-kb",
    "9",
  ]);
  assert.equal(options.students, 2);
  assert.equal(options.diagnosisStudents, 2);
  assert.equal(options.files, 2002);
  for (const args of [
    ["--students", "0"],
    ["--students", "501"],
    ["--duration", "-1"],
    ["--interval", "NaN"],
    ["--diagnosis-students", "31"],
    ["--profile", "invalid"],
    ["--ramp", "60"],
    ["--mode", "invalid"],
    ["--url", "https://example.com"],
    ["--files", "10000", "--file-kb", "8192"],
    ["--max-disk-mb", "32", "--files", "128", "--file-kb", "512"],
  ])
    assert.throws(() => parseOptions(args));
});

test("가상 좌석은 중복되지 않으며 온라인 좌석 수 제한을 준수한다", () => {
  const students = createStudents(500);
  assert.equal(new Set(students.map(({ seatId }) => seatId)).size, 500);
  assert.equal(students.filter(({ online }) => online).length, 100);
  assert.equal(createStudents(2).filter(({ online }) => online).length, 1);
});

test("2000개 이상의 가상 실습 파일 목록과 파일 청크를 원본대로 복원한다", () => {
  const workspace = createWorkspace({ files: 2002, fileKb: 65, snapshotKb: 4 });
  const files = [];
  let offset = 0;
  while (offset !== null) {
    const { data } = workspace.result({
      name: "find_workspace_files",
      args: { offset },
    });
    files.push(...data.files);
    offset = data.nextOffset;
  }
  assert.deepEqual(files, workspace.files);
  let source = "";
  offset = 0;
  while (offset !== null) {
    const { data } = workspace.result({
      name: "read_source_file",
      args: { file: files.at(-1), dashboardOffset: offset },
    });
    assert.equal(data.version, workspace.versionFor(files.at(-1)));
    source += data.content;
    offset = data.nextOffset;
  }
  assert.equal(source, workspace.contentFor(files.at(-1)));
  assert.equal(Buffer.byteLength(source), 65 * 1024);
  assert.equal(
    workspace.result({ name: "read_source_file", args: { file: "unknown" } })
      .ok,
    false,
  );
});

test("성공률에서 복합 검증 기록을 제외하고 실제 요청 실패만 집계한다", async () => {
  const metrics = new Metrics();
  await metrics.measure("HTTP", async () => "ok");
  await assert.rejects(
    metrics.measure("HTTP", async () => {
      throw Error("HTTP 429");
    }),
  );
  metrics.record("검증/작업", 10, false, "HTTP 429");
  assert.deepEqual(metrics.total(), { count: 2, success: 1 });
  const lines = [];
  metrics.report((line) => lines.push(line));
  assert.ok(lines.some((line) => line.includes("P95")));
  assert.ok(lines.some((line) => line.includes("HTTP 429")));
});
