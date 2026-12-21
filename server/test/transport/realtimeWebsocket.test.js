import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { tunnelRequest } from "../../test-support/tunnelRequest.js";
import {
  createLectureServer,
  TEST_ACCESS_CODE,
  authHeaders,
} from "../../test-support/studentAuth.js";
import { makeClient } from "../../test-support/httpClient.js";

async function setup(t, tunnels = true) {
  const server = createLectureServer({
    tunnelEnabled: tunnels,
    dashboardTunnelEnabled: tunnels,
    dashboardAccessCode: "ta-test",
  });
  const listeners = [
    server,
    server.studentTunnelServer,
    server.dashboardTunnelServer,
  ].filter(Boolean);
  await Promise.all(
    listeners.map((listener) => {
      listener.listen(0, "127.0.0.1");
      return once(listener, "listening");
    }),
  );
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  return listeners.map(
    (listener) => `http://127.0.0.1:${listener.address().port}`,
  );
}

function connect(t, base, path, headers = {}) {
  const socket = new WebSocket(base.replace("http:", "ws:") + path, {
    headers,
  });
  const events = [];
  socket.on("message", (bytes) => events.push(JSON.parse(bytes.toString())));
  socket.on("error", () => {});
  t.after(() => socket.terminate());
  return { socket, events };
}

async function waitForEvent(events, name, start = 0) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const found = events.slice(start).find((event) => event.event === name);
    if (found) return found;
    await delay(10);
  }
  assert.fail(`missing event: ${name}`);
}

test("dashboard snapshot readiness and local cursor polling work without SSE", async (t) => {
  const [local] = await setup(t, false);
  const { events } = connect(t, local, "/api/dashboard/socket");
  await waitForEvent(events, "realtime:ready");
  assert.deepEqual(
    events.slice(0, 7).map(({ event }) => event),
    [
      "server-run",
      "seat-layout",
      "students",
      "help-requests",
      "online-questions",
      "activity-logs-changed",
      "realtime:ready",
    ],
  );
  const first = await (await fetch(local + "/api/dashboard/poll")).json();
  const client = makeClient(t, local);
  const student = { seatId: "seat-1", clientId: randomUUID() };
  assert.equal((await client.post("student/connect", student)).status, 200);
  await waitForEvent(events, "students", 7);
  const next = await (
    await fetch(
      local + `/api/dashboard/poll?runId=${first.runId}&cursor=${first.cursor}`,
    )
  ).json();
  assert.equal(next.reset, false);
  assert.ok(next.events.some(({ event }) => event === "students"));
  assert.equal(
    (
      await fetch(local + "/api/dashboard/poll", {
        headers: { "X-Forwarded-Proto": "https" },
      })
    ).status,
    403,
  );
  assert.equal(
    (await fetch(local + "/api/dashboard/screen-frame?seatId=seat-1")).status,
    200,
  );
});

test("authenticated student socket wakes for TA actions and closes on revocation", async (t) => {
  const [local] = await setup(t);
  const client = makeClient(t, local);
  const student = { seatId: "online-1", clientId: randomUUID() };
  const registration = await client.post("student/connect", student);
  assert.equal(registration.status, 200);
  const { runId } = registration.data;
  const headers = authHeaders("heartbeat", student, runId);
  const { socket, events } = connect(t, local, "/api/student/socket", headers);
  assert.equal((await waitForEvent(events, "wake")).adaptiveHeartbeat, true);

  async function expectWake(action, body, targetEvents = events) {
    const before = targetEvents.length;
    assert.equal((await client.post(`dashboard/${action}`, body)).status, 200);
    await waitForEvent(targetEvents, "wake", before);
  }
  await expectWake("ping", { seatId: student.seatId });
  const heartbeat = await client.post("student/heartbeat", student);
  assert.ok(heartbeat.data.pingId);
  const onsite = { seatId: "seat-1", clientId: randomUUID() };
  assert.equal((await client.post("student/connect", onsite)).status, 200);
  const onsiteEvents = connect(
    t,
    local,
    "/api/student/socket",
    authHeaders("heartbeat", onsite, runId),
  ).events;
  await waitForEvent(onsiteEvents, "wake");
  const help = await client.post("student/help-request", onsite);
  assert.equal(help.status, 200);
  await expectWake(
    "help-requests/start",
    {
      id: help.data.request.id,
      expectedRevision: help.data.request.revision,
    },
    onsiteEvents,
  );
  const question = await client.post("student/questions/send", {
    ...student,
    text: "question",
  });
  assert.equal(question.status, 200);
  await expectWake("questions/answer", {
    id: question.data.question.id,
    text: "answer",
  });
  await expectWake("screen-share/request", { seatId: student.seatId });
  const closed = once(socket, "close", { signal: AbortSignal.timeout(2000) });
  const { events: stateEvents } = await (
    await fetch(local + "/api/dashboard/poll")
  ).json();
  const session = stateEvents
    .find(({ event }) => event === "students")
    .payload.find(({ seatId }) => seatId === student.seatId);
  assert.equal(
    (
      await client.post("dashboard/student-disconnect", {
        seatId: student.seatId,
        sessionId: session.sessionId,
        runId,
      })
    ).status,
    200,
  );
  await closed;
  assert.equal(socket.readyState, WebSocket.CLOSED);
});

test("WebSocket tunnel boundaries preserve role and HTTPS authentication", async (t) => {
  const [local, studentTunnel, dashboardTunnel] = await setup(t);
  const headers = {
    Host: "lecture-ta.trycloudflare.com",
    "X-Forwarded-Proto": "https",
    Origin: "https://lecture-ta.trycloudflare.com",
  };
  const login = await tunnelRequest(dashboardTunnel + "/dashboard-login", {
    method: "POST",
    headers,
    body: new URLSearchParams({ accessCode: "ta-test" }),
  });
  assert.equal(login.status, 303);
  headers.Cookie = login.headers.get("set-cookie").split(";")[0];
  const { events } = connect(
    t,
    dashboardTunnel,
    "/api/dashboard/socket",
    headers,
  );
  await waitForEvent(events, "realtime:ready");
  async function rejects(base, path, credentials, expected) {
    const socket = new WebSocket(base.replace("http:", "ws:") + path, {
      headers: credentials,
    });
    socket.on("error", () => {});
    t.after(() => socket.terminate());
    const [, response] = await once(socket, "unexpected-response", {
      signal: AbortSignal.timeout(2000),
    });
    response.resume();
    assert.equal(response.statusCode, expected);
    socket.terminate();
  }
  await rejects(
    dashboardTunnel,
    "/api/dashboard/socket",
    { ...headers, Cookie: "" },
    401,
  );
  await rejects(
    dashboardTunnel,
    "/api/dashboard/socket",
    { ...headers, Origin: "https://other.example" },
    403,
  );
  await rejects(studentTunnel, "/api/dashboard/socket", headers, 403);
  await rejects(local, "/api/dashboard/socket", headers, 403);
  await rejects(dashboardTunnel, "/api/student/socket", headers, 403);
  await rejects(
    local,
    "/api/student/socket",
    { "X-LCT-Access-Code": TEST_ACCESS_CODE },
    403,
  );
});

test("opt-in dashboard receives only changed seats over socket and cursor polling", async (t) => {
  const [local] = await setup(t, false);
  const modern = connect(t, local, "/api/dashboard/socket?studentDelta=1");
  const legacy = connect(t, local, "/api/dashboard/socket");
  await Promise.all([
    waitForEvent(modern.events, "realtime:ready"),
    waitForEvent(legacy.events, "realtime:ready"),
  ]);
  const client = makeClient(t, local);
  const first = { seatId: "seat-1", clientId: randomUUID() };
  const second = { seatId: "seat-2", clientId: randomUUID() };
  assert.equal((await client.post("student/connect", first)).status, 200);
  await waitForEvent(modern.events, "students:delta", 7);
  await waitForEvent(legacy.events, "students", 7);
  const cursor = await (
    await fetch(local + "/api/dashboard/poll?studentDelta=1")
  ).json();
  const start = modern.events.length;
  const legacyStart = legacy.events.length;
  assert.equal((await client.post("student/connect", second)).status, 200);
  const delta = (await waitForEvent(modern.events, "students:delta", start))
    .payload;
  assert.deepEqual(
    delta.upsert.map(({ seatId }) => seatId),
    ["seat-2"],
  );
  assert.deepEqual(delta.remove, []);
  assert.equal(
    (await waitForEvent(legacy.events, "students", legacyStart)).payload.length,
    2,
  );
  const poll = await (
    await fetch(
      local +
        `/api/dashboard/poll?studentDelta=1&runId=${cursor.runId}&cursor=${cursor.cursor}`,
    )
  ).json();
  assert.equal(poll.reset, false);
  assert.deepEqual(
    poll.events.find(({ event }) => event === "students:delta").payload,
    delta,
  );
  const legacyPoll = await (
    await fetch(
      local +
        `/api/dashboard/poll?runId=${cursor.runId}&cursor=${cursor.cursor}`,
    )
  ).json();
  assert.equal(
    legacyPoll.events.find(({ event }) => event === "students").payload.length,
    2,
  );
});

test("unchanged student broadcasts preserve legacy snapshots without advancing the modern cursor", async (t) => {
  const [local] = await setup(t, false);
  const modern = connect(t, local, "/api/dashboard/socket?studentDelta=1");
  const legacy = connect(t, local, "/api/dashboard/socket");
  await Promise.all([
    waitForEvent(modern.events, "realtime:ready"),
    waitForEvent(legacy.events, "realtime:ready"),
  ]);
  const client = makeClient(t, local);
  const student = { seatId: "seat-1", clientId: randomUUID() };
  assert.equal((await client.post("student/connect", student)).status, 200);
  await waitForEvent(modern.events, "students:delta", 7);
  await waitForEvent(legacy.events, "students", 7);
  const before = await (
    await fetch(local + "/api/dashboard/poll?studentDelta=1")
  ).json();
  const modernStart = modern.events.length;
  const legacyStart = legacy.events.length;
  assert.equal((await client.post("student/connect", student)).status, 200);
  await waitForEvent(legacy.events, "students", legacyStart);
  const response = await fetch(
    local +
      "/api/dashboard/poll?studentDelta=1&runId=" +
      before.runId +
      "&cursor=" +
      before.cursor,
  );
  const after = await response.json();
  assert.equal(after.cursor, before.cursor);
  assert.deepEqual(after.events, []);
  assert.ok(
    !modern.events
      .slice(modernStart)
      .some(({ event }) => event === "students:delta"),
  );
});
