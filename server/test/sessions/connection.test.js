import { makeClient } from "../../test-support/httpClient.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLectureServer, fetch } from "../../test-support/studentAuth.js";
import { readWorkDetails } from "../../test-support/workSnapshots.js";

const CONNECTION_TEST_OPTIONS = { timeout: 10000 };

async function setup(
  t,
  sessionTimeoutMs = 15000,
  historyFile = null,
  activityLogFile = null,
  layoutFile = null,
  telemetryRoot = null,
) {
  const server = createLectureServer({
    sessionTimeoutMs,
    historyFile,
    activityLogFile,
    layoutFile,
    telemetryRoot,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  return connectDashboard(t, baseUrl);
}

async function connectDashboard(t, baseUrl) {
  const client = makeClient(t, baseUrl);
  const events = new Map();
  const waiting = new Map();
  await client.dashboard((socket) =>
    socket.onAny((event, data) => {
      const waiter = waiting.get(event);
      if (waiter) {
        waiting.delete(event);
        waiter(data);
      } else {
        if (!events.has(event)) events.set(event, []);
        events.get(event).push(data);
      }
    }),
  );
  function nextEvent(event) {
    const queue = events.get(event);
    if (queue?.length) return Promise.resolve(queue.shift());
    return new Promise((resolve) => waiting.set(event, resolve));
  }
  async function nextLogs() {
    await nextEvent("activity-logs-changed");
    return (await fetch(`${baseUrl}/api/dashboard/logs`)).json();
  }
  return {
    nextRun: () => nextEvent("server-run"),
    nextLayout: () => nextEvent("seat-layout"),
    nextSnapshot: () => nextEvent("students"),
    nextHistory: () => nextEvent("help-requests"),
    nextLogs,
    nextLogNotice: () => nextEvent("activity-logs-changed"),
    post: client.post,
    disconnectStudent: client.disconnectStudent,
    baseUrl,
  };
}

test(
  "registration, duplicate seat, dashboard ping, acknowledgement, disconnect",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const { nextSnapshot, post, baseUrl } = await setup(t);
    const student = {
      seatId: "seat-1",
      clientId: randomUUID(),
    };
    assert.deepEqual(await nextSnapshot(), []);
    assert.equal((await fetch(`${baseUrl}/api/health`)).status, 200);
    assert.equal((await post("student/connect", student)).status, 200);
    const connected = await nextSnapshot();
    assert.equal(connected[0].seatId, student.seatId);
    assert.equal(connected[0].isConnected, true);
    assert.equal("clientId" in connected[0], false);
    assert.equal(
      (await post("student/connect", { ...student, clientId: randomUUID() }))
        .status,
      409,
    );
    assert.equal(
      (await post("dashboard/ping", { seatId: student.seatId })).status,
      200,
    );
    assert.equal((await nextSnapshot())[0].lastPingAt, null);
    const { data } = await post("student/work:sync", student);
    assert.ok(data.pingId);
    await post("student/work:sync", {
      ...student,
      acknowledgedPing: data.pingId,
    });
    assert.ok((await nextSnapshot())[0].lastPingAt);
    assert.equal((await post("student/disconnect", student)).status, 200);
    assert.deepEqual(await nextSnapshot(), []);
  },
);

test(
  "stale session expires and can be registered again",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const { nextSnapshot, post, disconnectStudent } = await setup(t, 100);
    const student = {
      seatId: "seat-2",
      clientId: randomUUID(),
    };
    await nextSnapshot();
    await post("student/connect", student);
    assert.equal((await nextSnapshot()).length, 1);
    disconnectStudent(student.clientId);
    const [recovering] = await nextSnapshot();
    assert.equal(recovering.isConnected, false);
    assert.equal(recovering.isRecovering, true);
    assert.equal((await post("student/work:sync", student)).status, 404);
    assert.equal((await post("student/connect", student)).status, 200);
    assert.equal((await nextSnapshot()).length, 1);
  },
);

test(
  "help request lifecycle, duplicate calls, optional fields and WebSocket synchronization",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const { nextSnapshot, nextHistory, post } = await setup(t);
    const student = { seatId: "seat-1", clientId: randomUUID() };
    assert.deepEqual(await nextSnapshot(), []);
    assert.deepEqual(await nextHistory(), []);
    assert.equal((await post("student/help-request", student)).status, 401);
    await post("student/connect", student);
    assert.equal((await nextSnapshot())[0].hasHelpRequest, false);
    const { data } = await post("student/help-request", student);
    const id = data.request.id;
    assert.equal(data.request.status, "pending");
    assert.equal("clientId" in data.request, false);
    assert.equal((await nextHistory())[0].id, id);
    assert.equal((await nextSnapshot())[0].activeHelpRequestId, id);
    assert.equal(
      (await post("student/help-request", student)).data.request.id,
      id,
    );
    assert.equal((await nextHistory()).length, 1);
    await nextSnapshot();
    assert.equal(
      (
        await post("dashboard/help-requests/complete", {
          id,
          expectedRevision: 2,
        })
      ).status,
      409,
    );
    assert.equal(
      (await post("dashboard/help-requests/start", { id, expectedRevision: 1 }))
        .status,
      200,
    );
    assert.equal((await nextHistory())[0].status, "in_progress");
    assert.equal((await nextSnapshot())[0].hasHelpRequest, true);
    assert.equal(
      (await post("student/work:sync", student)).data.helpRequestStatus,
      "in_progress",
    );
    assert.equal(
      (await post("dashboard/help-requests/start", { id, expectedRevision: 1 }))
        .status,
      409,
    );
    assert.equal(
      (
        await post("dashboard/help-requests/complete", {
          id,
          expectedRevision: 2,
          errorRelated: "yes",
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await post("dashboard/help-requests/complete", {
          id,
          expectedRevision: 2,
        })
      ).status,
      200,
    );
    const [completed] = await nextHistory();
    assert.equal(completed.status, "completed");
    assert.equal(completed.errorRelated, null);
    assert.equal(completed.reason, "");
    assert.equal(completed.notes, "");
    assert.ok(completed.startedAt && completed.completedAt);
    assert.equal((await nextSnapshot())[0].hasHelpRequest, false);
    assert.equal(
      (await post("student/work:sync", student)).data.helpRequestStatus,
      null,
    );
    assert.equal(
      (
        await post("dashboard/help-requests/complete", {
          id,
          expectedRevision: 2,
        })
      ).status,
      409,
    );
    const second = (await post("student/help-request", student)).data.request;
    assert.notEqual(second.id, id);
    assert.equal((await nextHistory()).length, 2);
    await nextSnapshot();
    await post("student/disconnect", student);
    assert.equal((await nextHistory())[0].status, "cancelled");
    assert.deepEqual(await nextSnapshot(), []);
    await post("student/connect", { ...student, clientId: randomUUID() });
    assert.equal((await nextSnapshot())[0].hasHelpRequest, false);
    assert.equal(
      (
        await post("dashboard/help-requests/start", {
          id: second.id,
          expectedRevision: second.revision,
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await post("dashboard/help-requests/complete", {
          id: second.id,
          expectedRevision: second.revision + 1,
        })
      ).status,
      409,
    );
  },
);

test(
  "history survives a fresh server instance without entering the current WebSocket history",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "lct-test-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const historyFile = join(directory, "history.json");
    const first = await setup(t, 15000, historyFile);
    const student = { seatId: "seat-3", clientId: randomUUID() };
    await first.post("student/connect", student);
    const { data } = await first.post("student/help-request", student);
    const id = data.request.id;
    await first.post("dashboard/help-requests/start", {
      id,
      expectedRevision: 1,
    });
    const completed = (
      await first.post("dashboard/help-requests/complete", {
        id,
        expectedRevision: 2,
      })
    ).data.request;
    assert.equal(completed.recordUpdatedAt, null);
    const { currentRun } = await (
      await fetch(`${first.baseUrl}/api/dashboard/help-requests/runs`)
    ).json();
    assert.equal(
      readFileSync(
        join(directory, "history", currentRun.id, "help-requests.jsonl"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map(JSON.parse)
        .at(-1).status,
      "completed",
    );
    const second = await setup(t, 15000, historyFile);
    assert.deepEqual(await second.nextSnapshot(), []);
    assert.deepEqual(await second.nextHistory(), []);
    const sessions = await (
      await fetch(`${second.baseUrl}/api/dashboard/help-requests/runs`)
    ).json();
    assert.notEqual(sessions.currentRun.id, currentRun.id);
    assert.deepEqual(
      sessions.runs.map((run) => run.id),
      [sessions.currentRun.id],
    );
    const archiveUrl = `${second.baseUrl}/api/dashboard/help-requests?runId=${currentRun.id}`;
    assert.equal((await fetch(archiveUrl)).status, 404);
    // 과거 호출의 기록 수정은 별도 지원하지만, 상태 변경은 여전히 금지한다.
    assert.equal(
      (
        await second.post("dashboard/help-requests/requeue", {
          id,
          runId: currentRun.id,
          expectedRevision: completed.revision,
        })
      ).status,
      409,
    );
    assert.deepEqual(
      (
        await (
          await fetch(`${second.baseUrl}/api/dashboard/help-requests`)
        ).json()
      ).items,
      [],
    );
    const logs = await (
      await fetch(`${second.baseUrl}/api/dashboard/logs`)
    ).json();
    assert.deepEqual(logs, []); // 호출 기록은 활동 로그와 별도로 관리한다.
    const third = await setup(t, 15000, historyFile);
    assert.equal(
      (
        await fetch(
          `${third.baseUrl}/api/dashboard/help-requests?runId=${currentRun.id}`,
        )
      ).status,
      404,
    );
  },
);

test(
  "activity logs persist connections without duplicate help events",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "lct-logs-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const historyFile = join(directory, "history.json");
    const activityLogFile = join(directory, "activity.json");
    const { post, nextLogs, baseUrl } = await setup(
      t,
      15000,
      historyFile,
      activityLogFile,
    );
    const student = { seatId: "seat-1", clientId: randomUUID() };
    assert.deepEqual(await nextLogs(), []);
    await post("student/connect", student);
    assert.equal((await nextLogs())[0].type, "student_connected");
    await post("student/connect", student);
    const { data } = await post("student/help-request", student);
    const { id } = data.request;
    await post("student/help-request", student);
    await post("dashboard/help-requests/start", { id, expectedRevision: 1 });
    await post("dashboard/help-requests/complete", {
      id,
      expectedRevision: 2,
      errorRelated: true,
      reason: "오류",
      notes: "해결",
    });
    const logsAfterComplete = await (
      await fetch(`${baseUrl}/api/dashboard/logs`)
    ).json();
    assert.equal(logsAfterComplete.length, 2);
    assert.equal(
      logsAfterComplete.filter((item) => item.type === "help_completed").length,
      1,
    );
    const history = await (
      await fetch(`${baseUrl}/api/dashboard/help-requests`)
    ).json();
    assert.equal(history.items[0].notes, "해결");
    await post("student/disconnect", student);
    const logs = await nextLogs();
    assert.equal(logs.length, 3);
    assert.equal(
      logs.find((log) => log.type === "student_disconnected").detail,
      "연결 해제 요청",
    );
    assert.ok(logs.every((log) => !("clientId" in log)));
    assert.equal((await post("student/disconnect", student)).status, 404);
    const restarted = await setup(t, 15000, historyFile, activityLogFile);
    assert.deepEqual(await restarted.nextLogs(), []);
    const firstRun = (
      await (await fetch(`${baseUrl}/api/dashboard/logs?page=1`)).json()
    ).run;
    const secondRun = (
      await (
        await fetch(`${restarted.baseUrl}/api/dashboard/logs?page=1`)
      ).json()
    ).run;
    assert.notEqual(firstRun.id, secondRun.id);
    const readJournal = (run) =>
      readFileSync(
        join(directory, "activity", run.lectureName, run.id, "activity.jsonl"),
        "utf8",
      )
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse);
    assert.deepEqual(
      new Set(readJournal(firstRun).map((entry) => entry.id)),
      new Set(logs.map((entry) => entry.id)),
    );
    assert.deepEqual(readJournal(secondRun), []);
  },
);

test(
  "session timeout broadcasts offline status and records a disconnect log",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const { post, nextSnapshot, nextLogs, disconnectStudent } = await setup(
      t,
      100,
    );
    const student = { seatId: "seat-2", clientId: randomUUID() };
    await nextSnapshot();
    await nextLogs();
    await post("student/connect", student);
    assert.equal((await nextSnapshot()).length, 1);
    assert.equal((await nextLogs()).length, 1);
    disconnectStudent(student.clientId);
    const [recovering] = await nextSnapshot();
    assert.equal(recovering.isConnected, false);
    assert.equal(recovering.isRecovering, true);
    const logs = await nextLogs();
    assert.equal(logs.length, 2);
    assert.match(
      logs.find((log) => log.type === "student_disconnected").detail,
      /응답 시간 초과/,
    );
  },
);

test(
  "all dashboards receive pending and accepted states; simultaneous acceptance succeeds once",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const firstDashboard = await setup(t);
    const secondDashboard = await connectDashboard(t, firstDashboard.baseUrl);
    const dashboards = [firstDashboard, secondDashboard];
    for (const dashboard of dashboards)
      assert.deepEqual(await dashboard.nextHistory(), []);

    const students = [1, 2].map((seatNumber) => ({
      seatId: `seat-${seatNumber}`,
      clientId: randomUUID(),
    }));
    for (const student of students)
      await firstDashboard.post("student/connect", student);
    const firstRequest = (
      await firstDashboard.post("student/help-request", students[0])
    ).data.request;
    for (const dashboard of dashboards) {
      const requests = await dashboard.nextHistory();
      assert.deepEqual(
        requests
          .filter((request) => request.status === "pending")
          .map((request) => request.id),
        [firstRequest.id],
      );
    }
    const secondRequest = (
      await firstDashboard.post("student/help-request", students[1])
    ).data.request;
    for (const dashboard of dashboards) {
      assert.equal(
        (await dashboard.nextHistory()).filter(
          (request) => request.status === "pending",
        ).length,
        2,
      );
    }

    const lateDashboard = await connectDashboard(t, firstDashboard.baseUrl);
    assert.equal(
      (await lateDashboard.nextHistory()).filter(
        (request) => request.status === "pending",
      ).length,
      2,
    );
    const acceptanceResults = await Promise.all(
      dashboards.map((dashboard) =>
        dashboard.post("dashboard/help-requests/start", {
          id: firstRequest.id,
          expectedRevision: firstRequest.revision,
        }),
      ),
    );
    assert.deepEqual(
      acceptanceResults.map((result) => result.status).sort(),
      [200, 409],
    );
    assert.match(
      acceptanceResults.find((result) => result.status === 409).data.error,
      /이미 수락/,
    );
    for (const dashboard of [...dashboards, lateDashboard]) {
      const requests = await dashboard.nextHistory();
      assert.equal(
        requests.find((request) => request.id === firstRequest.id).status,
        "in_progress",
      );
      assert.deepEqual(
        requests
          .filter((request) => request.status === "pending")
          .map((request) => request.id),
        [secondRequest.id],
      );
    }

    await secondDashboard.post("dashboard/help-requests/start", {
      id: secondRequest.id,
      expectedRevision: secondRequest.revision,
    });
    for (const dashboard of [...dashboards, lateDashboard]) {
      assert.equal(
        (await dashboard.nextHistory()).filter(
          (request) => request.status === "pending",
        ).length,
        0,
      );
    }
    const reconnectedDashboard = await connectDashboard(
      t,
      firstDashboard.baseUrl,
    );
    assert.equal(
      (await reconnectedDashboard.nextHistory()).filter(
        (request) => request.status === "pending",
      ).length,
      0,
    );
    const logs = await (
      await fetch(`${firstDashboard.baseUrl}/api/dashboard/logs`)
    ).json();
    assert.equal(logs.filter((log) => log.type.startsWith("help_")).length, 0);
  },
);

test(
  "numeric seat input follows reordered numbers and connected seats cannot move",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "lct-layout-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const layoutFile = join(directory, "layout.json");
    const first = await setup(t, 15000, null, null, layoutFile);
    const second = await connectDashboard(t, first.baseUrl);
    const original = await first.nextLayout();
    assert.deepEqual(await second.nextLayout(), original);
    const swapped = {
      ...original,
      seatPositions: original.seatPositions.map((seat) =>
        seat.id === "seat-1"
          ? { ...seat, column: 1 }
          : seat.id === "seat-2"
            ? { ...seat, column: 0 }
            : seat,
      ),
    };
    assert.equal(
      (await first.post("dashboard/seat-layout", swapped)).status,
      200,
    );
    const updated = await first.nextLayout();
    assert.deepEqual(await second.nextLayout(), updated);
    assert.equal(
      (await second.post("dashboard/seat-layout", original)).status,
      409,
    );
    const student = { seatNumber: 1, clientId: randomUUID() };
    const registration = await first.post("student/connect", student);
    assert.equal(registration.status, 200);
    assert.equal(registration.data.seatId, "seat-2");
    assert.equal(registration.data.seatNumber, 1);
    const session = {
      seatId: registration.data.seatId,
      clientId: student.clientId,
    };
    assert.equal(
      (
        await first.post("student/connect", {
          ...student,
          clientId: randomUUID(),
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await first.post("student/connect", {
          seatNumber: 61,
          clientId: randomUUID(),
        })
      ).status,
      400,
    );
    const request = (await first.post("student/help-request", session)).data
      .request;
    assert.equal(request.seatNumber, 1);
    assert.equal("studentName" in request, false);
    assert.equal(
      (
        await first.post("dashboard/seat-layout", {
          ...original,
          revision: updated.revision,
        })
      ).status,
      409,
    );
    assert.equal(
      (await first.post("student/work:sync", session)).data.seatNumber,
      1,
    );
    assert.equal((await first.post("student/disconnect", session)).status, 200);
    assert.equal(
      (await first.post("student/connect", { ...student, ...session })).data
        .seatNumber,
      1,
    );
    const restarted = await setup(t, 15000, null, null, layoutFile);
    assert.deepEqual(await restarted.nextLayout(), updated);
    const reconnected = await restarted.post("student/connect", {
      ...session,
      seatNumber: 1,
      runId: registration.data.runId,
    });
    assert.equal(reconnected.status, 409);
    const fresh = await restarted.post("student/connect", {
      seatNumber: 1,
      clientId: randomUUID(),
    });
    assert.equal(fresh.data.seatId, "seat-2");
  },
);

test(
  "log query filters, bounded pages, JSON and notification-only WebSocket",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const { post, baseUrl } = await setup(t);
    const dashboard = await connectDashboard(t, baseUrl, true);
    assert.deepEqual(await dashboard.nextLogNotice(), {});
    const student = { seatNumber: 1, clientId: randomUUID() };
    const registration = await post("student/connect", student);
    const session = {
      seatId: registration.data.seatId,
      clientId: student.clientId,
    };
    assert.deepEqual(await dashboard.nextLogNotice(), {});
    const help = (await post("student/help-request", session)).data.request;
    await post("dashboard/help-requests/start", {
      id: help.id,
      expectedRevision: help.revision,
    });
    await post("dashboard/help-requests/complete", {
      id: help.id,
      expectedRevision: help.revision + 1,
      reason: '오류, "질문"',
      notes: "해결\n완료",
    });
    for (let seatNumber = 2; seatNumber <= 20; seatNumber++) {
      assert.equal(
        (await post("student/connect", { seatNumber, clientId: randomUUID() }))
          .status,
        200,
      );
    }
    const getLogs = async (query) =>
      (await fetch(`${baseUrl}/api/dashboard/logs?${query}`)).json();
    const first = await getLogs("page=1&pageSize=15");
    assert.equal(first.summary.total, 21);
    assert.equal(first.summary.helpCompleted, 1);
    assert.equal(first.items.length, 15);
    assert.equal(first.totalPages, 2);
    // 제거된 검색 조건은 현재 실행의 조회 결과에 영향을 주지 않는다.
    const ignoredSearch = await getLogs(
      "page=1&pageSize=15&search=nonexistent",
    );
    assert.deepEqual(ignoredSearch.items, first.items);
    assert.deepEqual(ignoredSearch.summary, first.summary);
    assert.equal((await getLogs("page=2&pageSize=15")).items.length, 6);
    assert.equal(
      (await getLogs("seat=1&type=student_connected&level=info")).items[0]
        .seatNumber,
      1,
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/dashboard/logs?type=help_requested`)).status,
      400,
    );
    assert.equal(
      (await getLogs("from=2000-01-01&to=2001-01-01")).summary.total,
      0,
    );
    assert.equal((await getLogs("seat=1&level=warn")).summary.total, 0);
    assert.equal(
      (await fetch(`${baseUrl}/api/dashboard/logs?pageSize=999`)).status,
      400,
    );
    const jsonResponse = await fetch(
      `${baseUrl}/api/dashboard/logs/export?seat=1&type=student_connected`,
    );
    assert.equal(jsonResponse.status, 200);
    assert.match(
      jsonResponse.headers.get("content-type"),
      /application\/x-ndjson/,
    );
    const records = (await jsonResponse.text())
      .trim()
      .split("\n")
      .map(JSON.parse);
    const ignoredExportSearch = await fetch(
      `${baseUrl}/api/dashboard/logs/export?seat=1&type=student_connected&search=nonexistent`,
    );
    assert.equal(ignoredExportSearch.status, 200);
    assert.deepEqual(
      (await ignoredExportSearch.text()).trim().split("\n").map(JSON.parse),
      records,
    );
    assert.equal(records.length, 1);
    assert.equal(records[0].type, "student_connected");
    assert.equal(Object.hasOwn(records[0], "clientId"), false);
  },
);

test("legacy logs are preserved without mixing them into new runs", async (t) => {
  const { writeFileSync } = await import("node:fs");
  const directory = mkdtempSync(join(tmpdir(), "lct-legacy-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const activityLogFile = join(directory, "activity.json");
  const legacy = JSON.stringify([
    {
      id: "legacy",
      type: "student_disconnected",
      seatId: "seat-3",
      studentName: "private",
      occurredAt: "2025-01-01T00:00:00.000Z",
      detail: "응답 시간 초과",
    },
  ]);
  const legacyJournal = `${legacy}\n`;
  writeFileSync(activityLogFile, legacy);
  writeFileSync(join(directory, "activity.jsonl"), legacyJournal);
  const first = await setup(t, 15000, null, activityLogFile);
  assert.deepEqual(await first.nextLogs(), []);
  await first.post("student/connect", {
    seatNumber: 2,
    clientId: randomUUID(),
  });
  assert.equal((await first.nextLogs()).length, 1);
  const restarted = await setup(t, 15000, null, activityLogFile);
  assert.deepEqual(await restarted.nextLogs(), []);
  assert.equal(readFileSync(activityLogFile, "utf8"), legacy);
  assert.equal(
    readFileSync(join(directory, "activity.jsonl"), "utf8"),
    legacyJournal,
  );
  assert.equal(readdirSync(join(directory, "activity", "default")).length, 2);
});

test(
  "unfinished historical calls cannot affect the current run",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "lct-help-runs-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const historyFile = join(directory, "history.json");
    const activityLogFile = join(directory, "activity.json");
    const first = await setup(t, 15000, historyFile, activityLogFile);
    const clientId = randomUUID();
    const student = { seatId: "seat-1", clientId };
    await first.post("student/connect", student);
    const request = (await first.post("student/help-request", student)).data
      .request;
    const { currentRun } = await await (
      await fetch(`${first.baseUrl}/api/dashboard/help-requests/runs`)
    ).json();
    const second = await setup(t, 15000, historyFile, activityLogFile);
    assert.deepEqual(await second.nextHistory(), []);
    assert.deepEqual(await second.nextLogs(), []);
    assert.equal(
      (
        await second.post("dashboard/help-requests/start", {
          id: request.id,
          expectedRevision: request.revision,
          runId: currentRun.id,
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await second.post("dashboard/help-requests/record", {
          id: request.id,
          runId: currentRun.id,
        })
      ).status,
      409,
    );
    const freshStudent = { ...student, clientId: randomUUID() };
    assert.equal(
      (await second.post("student/connect", freshStudent)).status,
      200,
    );
    assert.equal(
      (await second.post("student/work:sync", freshStudent)).data
        .helpRequestStatus,
      null,
    );
    const newRequest = (await second.post("student/help-request", freshStudent))
      .data.request;
    assert.notEqual(newRequest.id, request.id);
    assert.equal(
      (
        await fetch(
          `${second.baseUrl}/api/dashboard/help-requests?runId=${currentRun.id}`,
        )
      ).status,
      404,
    );
    assert.deepEqual(
      (
        await (
          await fetch(`${second.baseUrl}/api/dashboard/help-requests`)
        ).json()
      ).items.map((item) => item.id),
      [newRequest.id],
    );
    assert.equal(
      (
        await fetch(
          `${second.baseUrl}/api/dashboard/help-requests?runId=../../invalid`,
        )
      ).status,
      404,
    );
  },
);

test(
  "runtime logger reports live events once without private request details",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const entries = [];
    const server = createLectureServer({
      logger: (entry) => entries.push(entry),
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeEventStreams();
      server.closeAllConnections();
      server.close();
    });
    const { post } = await connectDashboard(
      t,
      `http://127.0.0.1:${server.address().port}`,
    );
    const student = { seatNumber: 1, clientId: randomUUID() };
    const connected = await post("student/connect", student);
    const session = {
      seatId: connected.data.seatId,
      clientId: student.clientId,
    };
    const request = (await post("student/help-request", session)).data.request;
    await post("student/help-request", session);
    await post("dashboard/help-requests/start", {
      id: request.id,
      expectedRevision: request.revision,
    });
    await post("dashboard/help-requests/complete", {
      id: request.id,
      expectedRevision: request.revision + 1,
      notes: "private test note",
    });
    await post("student/disconnect", session);
    const businessEvents = [
      "server_started",
      "student_connected",
      "help_requested",
      "help_started",
      "help_completed",
      "student_disconnected",
    ];
    assert.deepEqual(
      entries
        .map((entry) => entry.event)
        .filter((event) => businessEvents.includes(event)),
      businessEvents,
    );
    assert.ok(entries.some((entry) => entry.event === "dashboard_connected"));
    assert.ok(entries.some((entry) => entry.event === "student_connected"));
    assert.equal(
      entries.find((entry) => entry.event === "help_requested").seatId,
      session.seatId,
    );
    assert.ok(
      entries.every((entry) => Number.isFinite(Date.parse(entry.timestamp))),
    );
    assert.ok(!JSON.stringify(entries).includes(student.clientId));
    assert.ok(!JSON.stringify(entries).includes("private test note"));
  },
);

test(
  "legacy combined history is preserved and archived once",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "lct-legacy-help-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const historyFile = join(directory, "history.json");
    const legacy = JSON.stringify([
      {
        id: randomUUID(),
        seatId: "seat-1",
        seatNumber: 1,
        clientId: randomUUID(),
        status: "completed",
        requestedAt: "2025-01-01T00:00:00Z",
        startedAt: "2025-01-01T00:01:00Z",
        completedAt: "2025-01-01T00:02:00Z",
        errorRelated: null,
        reason: "",
        notes: "",
      },
    ]);
    writeFileSync(historyFile, legacy);
    const first = await setup(t, 15000, historyFile);
    assert.deepEqual(await first.nextHistory(), []);
    const legacyUrl = `${first.baseUrl}/api/dashboard/help-requests?runId=legacy`;
    assert.equal((await fetch(legacyUrl)).status, 404);
    const second = await setup(t, 15000, historyFile);
    assert.equal(
      (
        await fetch(
          `${second.baseUrl}/api/dashboard/help-requests?runId=legacy`,
        )
      ).status,
      404,
    );
    assert.equal(readFileSync(historyFile, "utf8"), legacy);
  },
);

test(
  "current completed records can be written and edited with live synchronization",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const first = await setup(t);
    const second = await connectDashboard(t, first.baseUrl);
    const student = { seatId: "seat-1", clientId: randomUUID() };
    await second.nextHistory();
    await first.post("student/connect", student);
    const { id } = (await first.post("student/help-request", student)).data
      .request;
    assert.equal((await second.nextHistory())[0].status, "pending");
    assert.equal(
      (
        await first.post("dashboard/help-requests/record", {
          id,
          notes: "invalid",
        })
      ).status,
      409,
    );
    await first.post("dashboard/help-requests/start", {
      id,
      expectedRevision: 1,
    });
    await second.nextHistory();
    const completed = (
      await first.post("dashboard/help-requests/complete", {
        id,
        expectedRevision: 2,
      })
    ).data.request;
    await second.nextHistory();
    assert.equal(
      (
        await first.post("dashboard/help-requests/record", {
          id,
          errorRelated: "invalid",
        })
      ).status,
      400,
    );
    await first.post("dashboard/help-requests/record", {
      id,
      expectedRevision: completed.revision,
      errorRelated: false,
      reason: "질문",
      notes: "답변",
    });
    const written = (await second.nextHistory())[0];
    assert.equal(written.errorRelated, false);
    assert.equal(written.notes, "답변");
    assert.equal(written.completedAt, completed.completedAt);
    await second.post("dashboard/help-requests/record", {
      id,
      expectedRevision: written.revision,
      reason: "수정",
    });
    const edited = (await second.nextHistory())[0];
    assert.equal(edited.reason, "수정");
    assert.equal(edited.completedAt, completed.completedAt);
    assert.equal(
      (await first.post("student/work:sync", student)).data.helpRequestStatus,
      null,
    );
  },
);

test("seat summary is minimal, authenticated, and not persisted", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-telemetry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dashboard = await setup(t, 15000, null, null, null, root);
  const student = { seatId: "seat-1", clientId: randomUUID() };
  await dashboard.nextSnapshot();
  const connected = await dashboard.post("student/connect", student);
  await dashboard.nextSnapshot();
  const telemetry = {
    summaryOnly: true,
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    diagnostics: { counts: { errors: 1, warnings: 10 } },
    environment: { password: "private" },
  };
  assert.equal(
    (
      await dashboard.post("student/work:sync", {
        ...student,
        clientId: randomUUID(),
        telemetry,
      })
    ).status,
    403,
  );
  await dashboard.post("student/work:sync", { ...student, telemetry });
  const [status] = await dashboard.nextSnapshot();
  assert.equal(status.hasError, true);
  assert.deepEqual(status.telemetrySummary.counts, { errors: 1 });
  assert.ok(
    !readdirSync(join(root, connected.data.runId)).includes("seat-1.json"),
  );
  telemetry.diagnostics.counts.errors = 0;
  await dashboard.post("student/work:sync", { ...student, telemetry });
  assert.equal((await dashboard.nextSnapshot())[0].hasError, false);
});

test(
  "work snapshots require student identity and local dashboard access and remain isolated by seat and connection",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const dashboard = await setup(t);
    const student = { seatId: "seat-1", clientId: randomUUID() };
    await dashboard.post("student/connect", student);
    const snapshot = {
      dashboardVersion: 1,
      id: randomUUID(),
      capturedAt: new Date().toISOString(),
      trigger: "file_saved",
      triggerFile: "main.py",
      activeFile: "main.py",
      openEditorFiles: ["main.py", ".env"],
      projectFiles: [
        "main.py",
        "src/helper.py",
        ".env",
        "node_modules/test.js",
      ],
      projectSources: [
        { file: "src/helper.py", content: "print(2)", totalLines: 1 },
      ],
      sources: [
        {
          file: "main.py",
          language: "python",
          content: 'password="hidden-value"\nprint(1)',
          startLine: 1,
          totalLines: 2,
        },
        { file: ".env", content: "hidden-secret" },
      ],
      diagnostics: [
        {
          file: "main.py",
          severity: "errors",
          message: "test error",
          line: 2,
          column: 1,
        },
      ],
      execution: { terminalCount: 1 },
    };
    const url = `${dashboard.baseUrl}/api/dashboard/work-snapshots?seatId=seat-1&view=list`;
    const view = async () => (await readWorkDetails(url)).items;
    assert.equal((await fetch(url)).status, 200);
    assert.equal(
      (await fetch(url, { headers: { Origin: "https://external.example" } }))
        .status,
      403,
    );
    assert.equal(
      (
        await dashboard.post("student/work:sync", {
          ...student,
          clientId: randomUUID(),
          workSnapshots: [snapshot],
        })
      ).status,
      403,
    );
    assert.deepEqual(await view(), []);
    await dashboard.post("student/work:sync", {
      ...student,
      workSnapshots: [snapshot, snapshot],
    });
    const [item] = await view();
    const firstResponse = await fetch(url);
    const firstEtag = firstResponse.headers.get("etag");
    assert.ok(firstEtag);
    await firstResponse.json();
    const unchanged = await fetch(url, {
      headers: { "If-None-Match": firstEtag },
    });
    assert.equal(unchanged.status, 304);
    assert.equal(await unchanged.text(), "");
    assert.equal(
      (
        await fetch(url, {
          headers: {
            "If-None-Match": firstEtag,
            Origin: "https://external.example",
          },
        })
      ).status,
      403,
    );
    assert.equal((await view()).length, 1);
    assert.equal(item.trigger, "file_saved");
    assert.deepEqual(item.openEditorFiles, ["main.py"]);
    assert.equal(item.sources.length, 1);
    assert.deepEqual(item.projectFiles, ["main.py", "src/helper.py"]);
    assert.ok(!JSON.stringify(item).includes("hidden-value"));
    assert.equal(item.diagnostics[0].line, 2);
    const error = {
      ...snapshot,
      id: randomUUID(),
      trigger: "terminal_error",
      terminalExecutions: [
        {
          executionId: "one",
          at: snapshot.capturedAt,
          exitCode: 1,
          command: "python main.py",
          output: "error",
        },
      ],
    };
    await dashboard.post("student/work:sync", {
      ...student,
      workSnapshots: [error],
    });
    const updated = await fetch(url, {
      headers: { "If-None-Match": firstEtag },
    });
    assert.equal(updated.status, 200);
    assert.notEqual(updated.headers.get("etag"), firstEtag);
    assert.equal(
      (await readWorkDetails(url, await updated.json())).items[0]
        .terminalExecutions[0].exitCode,
      1,
    );
    assert.equal((await view())[0].terminalExecutions[0].exitCode, 1);
    assert.deepEqual(
      (
        await (
          await fetch(
            `${dashboard.baseUrl}/api/dashboard/work-snapshots?seatId=seat-2&view=list`,
          )
        ).json()
      ).items,
      [],
    );
    assert.equal(
      (await dashboard.post("student/screen-start", student)).status,
      400,
    );
    assert.equal(
      (await fetch(`${dashboard.baseUrl}/screen-capture`)).status,
      404,
    );
    await dashboard.post("student/disconnect", student);
    assert.deepEqual(await view(), []);
  },
);

test(
  "connected seats cannot be deleted, offline seats can be removed, and restart restores layout",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "lct-empty-layout-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const layoutFile = join(directory, "layout.json");
    const first = await setup(t, 15000, null, null, layoutFile);
    const run = await first.nextRun();
    const second = await connectDashboard(t, first.baseUrl);
    const original = await first.nextLayout();
    await second.nextLayout();
    assert.equal(original.seatPositions.length, 72);
    assert.equal(original.gridRows, 7);
    assert.equal(original.gridColumns, 14);
    const students = [1, 2].map((seatNumber) => ({
      seatNumber,
      seatId: `seat-${seatNumber}`,
      clientId: randomUUID(),
    }));
    for (const student of students)
      assert.equal((await first.post("student/connect", student)).status, 200);
    const denied = await first.post("dashboard/seat-layout", {
      ...original,
      runId: run.id,
      seatPositions: original.seatPositions.slice(1),
    });
    assert.equal(denied.status, 409);
    assert.deepEqual(JSON.parse(readFileSync(layoutFile, "utf8")), original);
    for (const student of students)
      assert.equal(
        (await first.post("student/work:sync", student)).status,
        200,
      );
    const partial = await first.post("dashboard/seat-layout", {
      ...original,
      runId: run.id,
      seatPositions: original.seatPositions.slice(0, 2),
    });
    assert.equal(partial.status, 200);
    assert.equal(partial.data.seatPositions.length, 2);
    assert.deepEqual(await first.nextLayout(), partial.data);
    assert.deepEqual(await second.nextLayout(), partial.data);
    assert.equal(
      (
        await first.post("dashboard/seat-layout", {
          ...partial.data,
          seatPositions: [],
        })
      ).status,
      409,
    );
    for (const student of students)
      assert.equal(
        (await first.post("student/disconnect", student)).status,
        200,
      );
    const empty = await first.post("dashboard/seat-layout", {
      ...partial.data,
      seatPositions: [],
    });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.data.seatPositions, []);
    assert.deepEqual(await first.nextLayout(), empty.data);
    assert.deepEqual(await second.nextLayout(), empty.data);
    assert.deepEqual(JSON.parse(readFileSync(layoutFile, "utf8")), empty.data);
    const added = await first.post("dashboard/seat-layout", {
      ...empty.data,
      nextSeatId: empty.data.nextSeatId + 1,
      seatPositions: [
        { id: `seat-${empty.data.nextSeatId}`, row: 4, column: 8 },
      ],
    });
    assert.equal(added.status, 200);
    assert.equal(added.data.seatPositions[0].id, "seat-61");
    const restarted = await setup(t, 15000, null, null, layoutFile);
    assert.deepEqual(await restarted.nextLayout(), added.data);
    assert.deepEqual(JSON.parse(readFileSync(layoutFile, "utf8")), added.data);
    assert.equal(
      (
        await restarted.post("dashboard/seat-layout", {
          ...original,
          runId: run.id,
          seatPositions: [],
        })
      ).status,
      409,
    );
    writeFileSync(layoutFile, "invalid json");
    const final = await setup(t, 15000, null, null, layoutFile);
    const recoveredLayout = await final.nextLayout();
    assert.notEqual(recoveredLayout.generation, original.generation);
    assert.deepEqual(
      { ...recoveredLayout, generation: original.generation },
      original,
    );
  },
);

test(
  "repeated selected and full deletion save the latest layout and preserve increasing seat IDs",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const dashboard = await setup(t);
    let currentLayout = await dashboard.nextLayout();
    for (let cycle = 0; cycle < 3; cycle++) {
      const cleared = await dashboard.post("dashboard/seat-layout", {
        ...currentLayout,
        seatPositions: [],
      });
      assert.equal(cleared.status, 200);
      assert.deepEqual(await dashboard.nextLayout(), cleared.data);
      const nextId = cleared.data.nextSeatId;
      const added = await dashboard.post("dashboard/seat-layout", {
        ...cleared.data,
        nextSeatId: nextId + 3,
        seatPositions: Array.from({ length: 3 }, (_, index) => ({
          id: `seat-${nextId + index}`,
          row: 0,
          column: index,
        })),
      });
      assert.equal(added.status, 200);
      assert.deepEqual(await dashboard.nextLayout(), added.data);
      const selectedIds = new Set([`seat-${nextId}`, `seat-${nextId + 2}`]);
      const partial = await dashboard.post("dashboard/seat-layout", {
        ...added.data,
        seatPositions: added.data.seatPositions.filter(
          (seat) => !selectedIds.has(seat.id),
        ),
      });
      assert.equal(partial.status, 200);
      assert.deepEqual(partial.data.seatPositions, [
        { id: `seat-${nextId + 1}`, row: 0, column: 1, seatNumber: 1 },
      ]);
      assert.deepEqual(await dashboard.nextLayout(), partial.data);
      currentLayout = partial.data;
    }
  },
);

test("error snapshots persist once, keep audit references and link to help requests", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "lct-error-event-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dashboard = await setup(t, 15000, null, null, null, root);
  const student = { seatId: "seat-1", clientId: randomUUID() };
  const connected = await dashboard.post("student/connect", student);
  const runId = connected.data.runId;
  const at = new Date().toISOString();
  const error = {
    dashboardVersion: 1,
    id: randomUUID(),
    capturedAt: at,
    trigger: "terminal_error",
    triggerFile: "main.py",
    sources: [
      {
        file: "main.py",
        content: 'password="hidden-value"\nraise ValueError()',
        startLine: 1,
      },
      { file: ".env", content: "must-not-store" },
    ],
    terminalExecutions: [
      {
        executionId: "terminal-1",
        at,
        command: "python main.py",
        exitCode: 1,
        output: "Traceback: ValueError",
      },
      {
        executionId: "terminal-2",
        at,
        command: "curl --password hidden-value",
        output: "",
      },
    ],
    analysis: { unused: "must-not-store" },
  };
  const summary = {
    summaryOnly: true,
    schemaVersion: 1,
    capturedAt: at,
    environment: {},
    workspace: {},
    diagnostics: { counts: { errors: 1 } },
    execution: {},
    extensions: {},
  };
  await dashboard.post("student/work:sync", { ...student, telemetry: summary });
  for (let index = 0; index < 2; index++) {
    const result = await dashboard.post("student/work:sync", {
      ...student,
      workSnapshots: [error],
    });
    assert.deepEqual(result.data.acknowledgedSnapshotIds, [error.id]);
  }
  const help = await dashboard.post("student/help-request", student);

  const journalPath = join(root, runId, "seat-1.json");
  let journal = JSON.parse(readFileSync(journalPath, "utf8"));
  const deadline = Date.now() + 3000;
  while (journal.length < 2 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    journal = JSON.parse(readFileSync(journalPath, "utf8"));
  }
  assert.equal(journal.length, 2);
  const [reference, link] = journal;
  assert.equal(reference.id, error.id);
  assert.equal(reference.schemaVersion, 4);
  assert.equal(reference.sources, undefined);
  assert.equal(reference.terminalExecutions, undefined);
  assert.equal(link.helpRequestId, help.data.request.id);
  assert.equal(link.snapshotId, error.id);
  const stored = JSON.parse(
    readFileSync(join(root, runId, reference.snapshotPath), "utf8"),
  );
  assert.equal(stored.id, error.id);
  assert.equal(stored.terminalExecutions[0].output, "Traceback: ValueError");
  assert.equal(stored.terminalExecutions[0].command, "python main.py");
  assert.equal(stored.terminalExecutions[1].command, "[민감 명령 생략]");
  assert.equal(stored.sources.length, 1);
  assert.ok(!/hidden-value|must-not-store/.test(JSON.stringify(stored)));
  assert.equal(readdirSync(join(root, runId, "snapshots")).length, 1);
  const view = await readWorkDetails(
    `${dashboard.baseUrl}/api/dashboard/work-snapshots?seatId=seat-1`,
  );
  assert.deepEqual(view.items[0], stored);
  await dashboard.post("student/disconnect", student);
  assert.equal(
    (
      await readWorkDetails(
        `${dashboard.baseUrl}/api/dashboard/work-snapshots?seatId=seat-1`,
      )
    ).items.length,
    0,
  );
  assert.equal(
    JSON.parse(readFileSync(join(root, runId, reference.snapshotPath), "utf8"))
      .id,
    error.id,
  );
});

test("online students do not block unified layout saves", async (t) => {
  const dashboard = await setup(t);
  const layout = await dashboard.nextLayout();
  assert.equal(
    (
      await dashboard.post("student/connect", {
        seatNumber: 1,
        attendanceMode: "online",
        clientId: randomUUID(),
      })
    ).status,
    200,
  );
  assert.equal(
    (await dashboard.post("dashboard/seat-layout", layout)).status,
    200,
  );
});

test(
  "online seat is delivered through initial WebSocket, updates, reconnect and disconnect",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const dashboard = await setup(t);
    const initial = await dashboard.nextLayout();
    assert.deepEqual(await dashboard.nextSnapshot(), []);
    const configured = await dashboard.post("dashboard/seat-layout", {
      ...initial,
      gridRows: 11,
      gridColumns: 22,
      nextSeatId: 149,
      seatPositions: [
        ...initial.seatPositions.filter((seat) => seat.id.startsWith("seat-")),
        ...Array.from({ length: 100 }, (_, index) => ({
          id: `online-${index < 12 ? index + 1 : index + 49}`,
          row: Math.floor(index / 10),
          column: 11 + (index % 10),
        })),
      ],
    });
    assert.equal(configured.status, 200);
    assert.deepEqual(await dashboard.nextSnapshot(), []);
    const clientId = randomUUID();
    const registration = await dashboard.post("student/connect", {
      seatNumber: 9876,
      attendanceMode: "online",
      clientId,
    });
    assert.equal(registration.status, 200);
    assert.equal(registration.data.seatId, "online-1");
    const connected = await dashboard.nextSnapshot();
    assert.equal(connected[0].seatId, "online-1");
    assert.equal(connected[0].seatNumber, 9876);
    assert.equal(connected[0].isConnected, true);
    const reloadedDashboard = await connectDashboard(
      t,
      dashboard.baseUrl,
      true,
    );
    assert.equal(
      (await reloadedDashboard.nextSnapshot())[0].seatId,
      "online-1",
    );
    assert.equal(
      (
        await dashboard.post("student/disconnect", {
          seatId: "online-1",
          clientId,
        })
      ).status,
      200,
    );
    assert.deepEqual(await dashboard.nextSnapshot(), []);
    assert.deepEqual(await reloadedDashboard.nextSnapshot(), []);
  },
);

test(
  "online editing broadcasts local numbering and protects connected seats",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const dashboard = await setup(t);
    const original = await dashboard.nextLayout();
    assert.deepEqual(await dashboard.nextSnapshot(), []);
    for (const seatNumber of [0, 10001])
      assert.equal(
        (
          await dashboard.post("student/connect", {
            seatNumber,
            attendanceMode: "online",
            clientId: randomUUID(),
          })
        ).status,
        400,
      );
    const clientId = randomUUID();
    assert.equal(
      (
        await dashboard.post("student/connect", {
          seatNumber: 1,
          attendanceMode: "online",
          clientId,
        })
      ).status,
      200,
    );
    assert.equal((await dashboard.nextSnapshot())[0].seatId, "online-1");
    await dashboard.nextLayout();
    const onlineDraft = original;
    assert.equal(
      (
        await dashboard.post("dashboard/seat-layout", {
          ...onlineDraft,
          seatPositions: [],
        })
      ).status,
      409,
    );
    const swapped = onlineDraft.seatPositions.map((seat) =>
      seat.id === "online-1"
        ? { ...seat, column: 12 }
        : seat.id === "online-2"
          ? { ...seat, column: 11 }
          : seat,
    );
    assert.equal(
      (
        await dashboard.post("dashboard/seat-layout", {
          ...onlineDraft,
          seatPositions: swapped,
        })
      ).status,
      409,
    );
    const offlineSwap = onlineDraft.seatPositions.map((seat) =>
      seat.id === "online-3"
        ? { ...seat, column: 12 }
        : seat.id === "online-4"
          ? { ...seat, column: 11 }
          : seat,
    );
    const updated = await dashboard.post("dashboard/seat-layout", {
      ...onlineDraft,
      seatPositions: offlineSwap,
    });
    assert.equal(updated.status, 200);
    assert.deepEqual(await dashboard.nextLayout(), updated.data);
    assert.equal(
      updated.data.seatPositions.find((seat) => seat.id === "online-4")
        .seatNumber,
      10002,
    );
    const students = await dashboard.nextSnapshot();
    assert.equal(students[0].seatId, "online-1");
    assert.equal(students[0].seatNumber, 1);
    assert.equal(
      (
        await dashboard.post("student/connect", {
          seatId: "online-1",
          clientId,
        })
      ).data.seatNumber,
      1,
    );
    assert.equal(
      (
        await dashboard.post("student/connect", {
          seatNumber: 1,
          attendanceMode: "online",
          clientId: randomUUID(),
        })
      ).status,
      // 다른 기기에서 같은 번호를 입력하면 뒤에 순서를 붙인 좌석을 배정한다.
      200,
    );
  },
);

test(
  "online learners connect with typed digits and a duplicate receives an ordered number",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const dashboard = await setup(t);
    await dashboard.nextLayout();
    const connect = (seatNumber, attendanceMode, clientId = randomUUID()) =>
      dashboard.post("student/connect", {
        seatNumber,
        attendanceMode,
        clientId,
      });
    const first = await connect(12, "online");
    assert.equal(first.data.seatId, "online-1");
    const layout = await dashboard.nextLayout();
    assert.equal(
      layout.seatPositions.find(({ id }) => id === "online-1").seatNumber,
      12,
    );
    // 같은 번호의 현장 좌석은 별도로 접속한다.
    assert.equal((await connect(12, "onsite")).data.seatId, "seat-12");
    const duplicate = await connect(12, "online");
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.data.seatId, "online-2");
    assert.equal(duplicate.data.seatNumber, 200012);
    assert.equal((await connect(3456, "online")).data.seatId, "online-3");
  },
);

test(
  "recovering seats are reserved, protected from deletion and explicitly releasable by a TA",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const dashboard = await setup(t, 100);
    const layout = await dashboard.nextLayout();
    await dashboard.nextSnapshot();
    const student = { seatId: "seat-1", clientId: randomUUID() };
    const { data: registration } = await dashboard.post(
      "student/connect",
      student,
    );
    const [initial] = await dashboard.nextSnapshot();
    const [recovering] = await dashboard.nextSnapshot();
    assert.equal(recovering.isRecovering, true);
    assert.equal(recovering.sessionId, initial.sessionId);
    const replacement = { seatId: student.seatId, clientId: randomUUID() };
    assert.equal(
      (await dashboard.post("student/connect", replacement)).data.code,
      "SEAT_RESERVED",
    );
    assert.equal(
      (
        await dashboard.post("dashboard/seat-layout", {
          ...layout,
          seatPositions: layout.seatPositions.filter(
            (seat) => seat.id !== student.seatId,
          ),
        })
      ).status,
      409,
    );
    const moved = layout.seatPositions.map((seat) =>
      seat.id === "seat-1"
        ? { ...seat, column: 1 }
        : seat.id === "seat-2"
          ? { ...seat, column: 0 }
          : seat,
    );
    assert.equal(
      (
        await dashboard.post("dashboard/seat-layout", {
          ...layout,
          seatPositions: moved,
        })
      ).status,
      409,
    );
    const release = {
      seatId: student.seatId,
      sessionId: initial.sessionId,
      runId: registration.runId,
    };
    assert.equal(
      (
        await dashboard.post("dashboard/student-disconnect", {
          ...release,
          sessionId: randomUUID(),
        })
      ).status,
      409,
    );
    assert.equal(
      (await dashboard.post("dashboard/student-disconnect", release)).status,
      200,
    );
    assert.deepEqual(await dashboard.nextSnapshot(), []);
    assert.equal(
      (await dashboard.post("student/heartbeat", student)).data.code,
      "SESSION_REVOKED",
    );
    assert.equal(
      (await dashboard.post("student/connect", student)).data.code,
      "SESSION_REVOKED",
    );
    assert.equal(
      (await dashboard.post("student/connect", replacement)).status,
      200,
    );
    const [replacementStatus] = await dashboard.nextSnapshot();
    assert.notEqual(replacementStatus.sessionId, initial.sessionId);
    assert.equal(
      (await dashboard.post("dashboard/student-disconnect", release)).status,
      409,
    );
  },
);

test("force disconnect of an active seat revokes auto-reconnect and isolates old support", async (t) => {
  const dashboard = await setup(t);
  await dashboard.nextSnapshot();
  const student = { seatId: "seat-1", clientId: randomUUID() };
  const { data: registration } = await dashboard.post(
    "student/connect",
    student,
  );
  const [connected] = await dashboard.nextSnapshot();
  const call = (await dashboard.post("student/help-request", student)).data
    .request;
  await dashboard.nextSnapshot();
  assert.equal(
    (
      await dashboard.post("dashboard/help-requests/start", {
        id: call.id,
        expectedRevision: call.revision,
      })
    ).status,
    200,
  );
  assert.equal(
    (await dashboard.nextSnapshot())[0].activeHelpRequestId,
    call.id,
  );
  assert.equal(
    (
      await dashboard.post("dashboard/student-disconnect", {
        seatId: student.seatId,
        sessionId: connected.sessionId,
        runId: registration.runId,
      })
    ).status,
    200,
  );
  assert.deepEqual(await dashboard.nextSnapshot(), []);
  assert.equal(
    (await dashboard.post("student/heartbeat", student)).data.code,
    "SESSION_REVOKED",
  );
  assert.equal(
    (await dashboard.post("student/connect", student)).data.code,
    "SESSION_REVOKED",
  );
  assert.equal(
    (
      await dashboard.post("student/connect", {
        ...student,
        clientId: randomUUID(),
      })
    ).status,
    200,
  );
  assert.equal((await dashboard.nextSnapshot())[0].activeHelpRequestId, null);
  const { items } = await (
    await fetch(`${dashboard.baseUrl}/api/dashboard/help-requests`)
  ).json();
  assert.equal(items.find((item) => item.id === call.id).status, "cancelled"); // 종료 사유와 이력 보존
  assert.equal(
    items.find((item) => item.id === call.id).cancelReason,
    "조교에 의한 연결 해제",
  );
});

test("an explicit reconnect with the same client ID cannot inherit stale support", async (t) => {
  const dashboard = await setup(t);
  await dashboard.nextSnapshot();
  const student = { seatId: "seat-1", clientId: randomUUID() };
  await dashboard.post("student/connect", student);
  await dashboard.nextSnapshot();
  const first = (await dashboard.post("student/help-request", student)).data
    .request;
  assert.ok(first.id);
  await dashboard.post("student/disconnect", student);
  await dashboard.post("student/connect", student);
  const second = (await dashboard.post("student/help-request", student)).data
    .request;
  assert.notEqual(first.id, second.id);
});

test("support requeue permits another start and rejects stale completion or record editing", async (t) => {
  const dashboard = await setup(t);
  const secondDashboard = await connectDashboard(t, dashboard.baseUrl);
  const student = { seatId: "seat-1", clientId: randomUUID() };
  await dashboard.post("student/connect", student);
  const initial = (await dashboard.post("student/help-request", student)).data
    .request;
  const started = (
    await dashboard.post("dashboard/help-requests/start", {
      id: initial.id,
      expectedRevision: initial.revision,
    })
  ).data.request;
  const requeued = (
    await dashboard.post("dashboard/help-requests/requeue", {
      id: started.id,
      expectedRevision: started.revision,
    })
  ).data.request;
  assert.equal(requeued.status, "pending");
  assert.equal(requeued.startedAt, null);
  assert.equal(requeued.requestedAt, initial.requestedAt);
  assert.equal(
    (await dashboard.post("student/heartbeat", student)).data.helpRequestStatus,
    "pending",
  );
  const restarted = (
    await secondDashboard.post("dashboard/help-requests/start", {
      id: initial.id,
      expectedRevision: requeued.revision,
    })
  ).data.request;
  assert.equal(
    (
      await dashboard.post("dashboard/help-requests/complete", {
        id: initial.id,
        expectedRevision: started.revision,
      })
    ).data.code,
    "HELP_REVISION_CONFLICT",
  );
  const completed = (
    await secondDashboard.post("dashboard/help-requests/complete", {
      id: initial.id,
      expectedRevision: restarted.revision,
    })
  ).data.request;
  const outcomes = await Promise.all([
    dashboard.post("dashboard/help-requests/record", {
      id: initial.id,
      expectedRevision: completed.revision,
      notes: "first",
    }),
    secondDashboard.post("dashboard/help-requests/record", {
      id: initial.id,
      expectedRevision: completed.revision,
      notes: "second",
    }),
  ]);
  assert.deepEqual(outcomes.map((result) => result.status).sort(), [200, 409]);
  const winningRecord = outcomes.find((result) => result.status === 200).data
    .request;
  const history = await (
    await fetch(`${dashboard.baseUrl}/api/dashboard/help-requests`)
  ).json();
  assert.equal(history.items[0].notes, winningRecord.notes);
  const logs = await (
    await fetch(`${dashboard.baseUrl}/api/dashboard/logs`)
  ).json();
  assert.equal(logs.filter((log) => log.type === "help_completed").length, 1);
});

test(
  "help history and notifications are independent of the activity journal",
  CONNECTION_TEST_OPTIONS,
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "lct-help-outbox-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const historyFile = join(directory, "history.json");
    const activityFile = join(directory, "activity.json");
    const dashboard = await setup(t, 15000, historyFile, activityFile);
    const run = await dashboard.nextRun();
    await dashboard.nextHistory();
    const student = { seatId: "seat-1", clientId: randomUUID() };
    await dashboard.post("student/connect", student);
    const pending = (await dashboard.post("student/help-request", student)).data
      .request;
    await dashboard.nextHistory();
    const activityPath = join(
      directory,
      "activity",
      run.lectureName,
      run.id,
      "activity.jsonl",
    );
    const backupPath = activityPath + ".backup";
    renameSync(activityPath, backupPath);
    mkdirSync(activityPath);
    const result = await dashboard.post("dashboard/help-requests/start", {
      id: pending.id,
      expectedRevision: pending.revision,
    });
    assert.equal(result.status, 200);
    assert.equal((await dashboard.nextHistory())[0].status, "in_progress");
    const historyPath = join(
      directory,
      "history",
      run.id,
      "help-requests.jsonl",
    );
    const stored = readFileSync(historyPath, "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse)
      .at(-1);
    assert.equal(stored.status, "in_progress");
    assert.equal("pendingEvents" in result.data.request, false);
    rmSync(activityPath, { recursive: true });
    renameSync(backupPath, activityPath);
    const logs = readFileSync(activityPath, "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].type, "student_connected");
  },
);
