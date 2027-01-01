import { test } from "node:test";
import assert from "node:assert/strict";
import { parseOptions } from "../load-test/options.mjs";
import { Metrics } from "../load-test/metrics.mjs";
import {
  configureSeats,
  createStudents,
  createWorkspace,
} from "../load-test/workload.mjs";
import { createSeatLayoutStore } from "../../server/src/repositories/seatLayout.js";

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

test("가상 좌석은 중복되지 않으며 신규 ID 발급 정책을 준수한다", async () => {
  const store = createSeatLayoutStore();
  const client = {
    async get(action) {
      assert.equal(action, "snapshot");
      return { events: [{ event: "seat-layout", payload: store.snapshot() }] };
    },
    async dashboard(action, layout) {
      assert.equal(action, "seat-layout");
      const result = store.update(layout);
      assert.equal(result.status, 200, result.error);
      return result.layout;
    },
  };

  // 초기 배치 확장, 삭제 후 재확장, 최대 부하, 동일 조건 반복을 검증한다.
  for (const count of [200, 2, 200, 500, 500, 1]) {
    const previous = store.snapshot();
    const previousIds = new Set(previous.seatPositions.map(({ id }) => id));
    const students = createStudents(count);
    await configureSeats(client, students);
    // 온라인 좌석은 접속할 때 입력한 번호로 배정된다.
    const onlineIds = new Set();
    for (const student of students.filter(({ online }) => online)) {
      student.seatId = store.claimOnlineSeat(student.number, (id) =>
        onlineIds.has(id),
      );
      onlineIds.add(student.seatId);
    }

    const updated = store.snapshot();
    assert.equal(updated.seatPositions.length, count);
    assert.equal(new Set(students.map(({ seatId }) => seatId)).size, count);
    assert.equal(
      students.filter(({ online }) => online).length,
      count === 1 ? 0 : Math.max(1, Math.floor(count / 5)),
    );

    const newIds = students
      .map(({ seatId }) => seatId)
      .filter((id) => !previousIds.has(id));
    assert.deepEqual(
      newIds.map((id) => Number(id.split("-")[1])),
      Array.from(
        { length: newIds.length },
        (_, index) => previous.nextSeatId + index,
      ),
    );
    assert.equal(updated.nextSeatId, previous.nextSeatId + newIds.length);

    for (const student of students) {
      const prefix = student.online ? "online-" : "seat-";
      const previousSeat = previous.seatPositions.find(
        ({ id, seatNumber }) =>
          id.startsWith(prefix) && seatNumber === student.number,
      );
      if (previousSeat) assert.equal(student.seatId, previousSeat.id);
      assert.equal(
        student.seatId,
        store.seatIdFor(student.number, student.online ? "online" : "onsite"),
      );
    }
  }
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
