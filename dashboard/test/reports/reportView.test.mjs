import test from "node:test";
import assert from "node:assert/strict";
import {
  formatDashboardRoute,
  readDashboardRoute,
} from "../../src/app/dashboardRoute.ts";
import {
  matchesReportEvent,
  receivers,
  reportState,
} from "../../src/features/reports/reportView.ts";

test("report menus keep their own address", () => {
  for (const menu of ["report-approval", "lecture-materials"]) {
    const route = readDashboardRoute(`#${menu}`);
    assert.deepEqual(route, { menu, historySeat: null });
    assert.equal(formatDashboardRoute(route), `#${menu}`);
  }
});

test("report state shows an outdated report before anything else", () => {
  const report = { current: true, held: true, issues: 0 };
  assert.equal(reportState(report)[1], "승인 대기");
  assert.equal(reportState({ ...report, issues: 2 })[1], "고칠 점 2개");
  assert.equal(reportState({ ...report, held: false })[1], "승인 완료");
  assert.equal(
    reportState({ ...report, held: false, current: false })[1],
    "다시 만들기 필요",
  );
});

test("report receivers are listed by name", () => {
  assert.equal(receivers(["현장 1번", "온라인 1번"]), "현장 1번, 온라인 1번");
  assert.equal(receivers([]), "지금 설문에 없음");
});

test("report change events filter refreshes by scope and lecture id", () => {
  assert.equal(
    matchesReportEvent({ scope: "reports", reason: "completed" }, "reports"),
    true,
  );
  assert.equal(
    matchesReportEvent({ scope: "reports", reason: "completed" }, "lectures"),
    false,
  );
  assert.equal(
    matchesReportEvent(
      { scope: "lectures", reason: "progress", lectureId: "lec-1" },
      "lectures",
      "lec-1",
    ),
    true,
  );
  assert.equal(
    matchesReportEvent(
      { scope: "lectures", reason: "progress", lectureId: "lec-2" },
      "lectures",
      "lec-1",
    ),
    false,
  );
  assert.equal(
    matchesReportEvent({ scope: "all", available: true }, "lectures", "lec-1"),
    true,
  );
});
