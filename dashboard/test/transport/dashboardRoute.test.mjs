import { test } from "node:test";
import assert from "node:assert/strict";
import {
  readDashboardRoute,
  formatDashboardRoute,
} from "../../src/app/dashboardRoute.ts";

test("menu routes survive navigation, reload and browser history restoration", () => {
  for (const menu of [
    "dashboard",
    "help-requests",
    "online-questions",
    "activity-logs",
    "seminar-admin",
  ]) {
    const route = { menu, historySeat: null };
    assert.deepEqual(readDashboardRoute(formatDashboardRoute(route)), route);
  }
  assert.deepEqual(readDashboardRoute(""), {
    menu: "dashboard",
    historySeat: null,
  });
  assert.deepEqual(readDashboardRoute("#lecture-analysis"), {
    menu: "dashboard",
    historySeat: null,
  });
  assert.deepEqual(readDashboardRoute("#unknown"), {
    menu: "dashboard",
    historySeat: null,
  });
});

test("seat-specific help history retains the seat through URL round trips", () => {
  const route = {
    menu: "help-requests",
    historySeat: { id: "seat-12", label: "12번" },
  };
  assert.deepEqual(readDashboardRoute(formatDashboardRoute(route)), route);
  assert.deepEqual(readDashboardRoute("#help-requests?seat=invalid"), {
    menu: "help-requests",
    historySeat: null,
  });
  assert.equal(
    readDashboardRoute("#activity-logs?seat=seat-1").historySeat,
    null,
  );
});

test("online seat history accepts stable IDs beyond the display-number limit", () => {
  const route = {
    menu: "help-requests",
    historySeat: { id: "online-105", label: "온라인-2" },
  };
  assert.deepEqual(readDashboardRoute(formatDashboardRoute(route)), route);
});
