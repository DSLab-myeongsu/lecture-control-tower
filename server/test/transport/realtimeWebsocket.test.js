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
    dashboardAccessCode: tunnels ? "ta-test" : null,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return [url, url, url];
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

test("dashboard snapshot readiness and local cursor retrieval work without SSE", async (t) => {
  const [local] = await setup(t, false);
  const { events } = connect(t, local, "/api/dashboard/socket");
  await waitForEvent(events, "realtime:ready");
  assert.deepEqual(
    events.slice(0, 8).map(({ event }) => event),
    [
      "server-run",
      "seat-layout",
      "students",
      "help-requests",
      "online-questions",
      "question-tags",
      "activity-logs-changed",
      "realtime:ready",
    ],
  );
  const first = await (await fetch(local + "/api/dashboard/snapshot")).json();
  const client = makeClient(t, local);
  const student = { seatId: "seat-1", clientId: randomUUID() };
  assert.equal((await client.post("student/connect", student)).status, 200);
  await waitForEvent(events, "students", 7);
  const next = await (
    await fetch(
      local +
        `/api/dashboard/snapshot?runId=${first.runId}&cursor=${first.cursor}`,
    )
  ).json();
  assert.equal(next.reset, false);
  assert.ok(next.events.some(({ event }) => event === "students"));
  assert.equal(
    (
      await fetch(local + "/api/dashboard/snapshot", {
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
  const registration = await client.post("student/connect", {
    seatNumber: 1,
    attendanceMode: "online",
    chromeOwner: true,
    clientId: student.clientId,
  });
  assert.equal(registration.status, 200);
  const { runId, sessionId } = registration.data;
  const headers = authHeaders("heartbeat", student, runId);
  const { socket, events } = connect(t, local, "/api/student/socket", headers);
  assert.equal((await waitForEvent(events, "wake")).adaptiveHeartbeat, true);

  async function expectWake(action, body, targetEvents = events) {
    const before = targetEvents.length;
    assert.equal((await client.post(`dashboard/${action}`, body)).status, 200);
    await waitForEvent(targetEvents, "wake", before);
  }
  await expectWake("ping", { seatId: student.seatId });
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
  assert.equal(
    (await client.post("student/chrome/screen-share/request", student)).status,
    200,
  );
  const { events: snapEvents } = await (
    await fetch(local + "/api/dashboard/snapshot")
  ).json();
  const seatSessionId = snapEvents
    .find(({ event }) => event === "students")
    .payload.find((seat) => seat.seatId === student.seatId).sessionId;
  await expectWake("screen-share/request", {
    seatId: student.seatId,
    sessionId: seatSessionId,
    accept: true,
  });
  const closed = once(socket, "close", { signal: AbortSignal.timeout(2000) });
  const { events: stateEvents } = await (
    await fetch(local + "/api/dashboard/snapshot")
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
    Host: "dslab-teaching-assistant.com",
    "X-Forwarded-Proto": "https",
    Origin: "https://dslab-teaching-assistant.com",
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
  await rejects(
    studentTunnel,
    "/api/dashboard/socket",
    { ...headers, Cookie: "" },
    401,
  );
  await rejects(
    local,
    "/api/dashboard/socket",
    { ...headers, "X-Forwarded-Proto": "http" },
    403,
  );
  await rejects(dashboardTunnel, "/api/student/socket", headers, 403);
  await rejects(
    local,
    "/api/student/socket",
    { "X-LCT-Access-Code": TEST_ACCESS_CODE },
    403,
  );
});

test("opt-in dashboard receives only changed seats over socket and cursor retrieval", async (t) => {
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
    await fetch(local + "/api/dashboard/snapshot?studentDelta=1")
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
        `/api/dashboard/snapshot?studentDelta=1&runId=${cursor.runId}&cursor=${cursor.cursor}`,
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
        `/api/dashboard/snapshot?runId=${cursor.runId}&cursor=${cursor.cursor}`,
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
    await fetch(local + "/api/dashboard/snapshot?studentDelta=1")
  ).json();
  const modernStart = modern.events.length;
  const legacyStart = legacy.events.length;
  assert.equal((await client.post("student/connect", student)).status, 200);
  await waitForEvent(legacy.events, "students", legacyStart);
  const response = await fetch(
    local +
      "/api/dashboard/snapshot?studentDelta=1&runId=" +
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

test("RPC concurrency rejection and large results preserve the socket", async (t) => {
  const { createServer } = await import("node:http");
  const { createRealtimeSockets } =
    await import("../../src/realtime/websocket.js");
  const server = createServer();
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  let entered = 0;
  const realtime = createRealtimeSockets({
    students: new Map(),
    revokedClients: new Set(),
    transport: { snapshotSince: () => ({ events: [] }) },
    routeAction: async (request, response) => {
      let payload = "";
      for await (const chunk of request) payload += chunk.toString();
      const body = JSON.parse(payload).body;
      if (body.wait) {
        entered++;
        await pending;
      }
      response.writeHead(200);
      response.end(
        JSON.stringify({
          data: body.large ? "x".repeat(4 * 1024 * 1024) : "ok",
        }),
      );
    },
  });
  realtime.attach(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    release();
    realtime.close();
    server.close();
  });
  const { socket, events } = connect(
    t,
    `http://127.0.0.1:${server.address().port}`,
    "/api/dashboard/socket?snapshotFallback=1",
  );
  await waitForEvent(events, "realtime:ready");
  const request = (requestId, body) =>
    socket.send(
      JSON.stringify({
        event: "rpc",
        requestId,
        action: "ping",
        packet: { body },
      }),
    );
  for (let index = 0; index < 8; index++)
    request(`wait-${index}`, { wait: true });
  for (let attempt = 0; entered < 8 && attempt < 200; attempt++)
    await delay(10);
  assert.equal(entered, 8);
  request("overflow", {});
  const overflow = await waitForEvent(events, "rpc:result");
  assert.equal(overflow.requestId, "overflow");
  assert.equal(overflow.status, 429);
  assert.equal(overflow.retryAfter, "1");
  assert.equal(socket.readyState, WebSocket.OPEN);
  release();
  for (
    let attempt = 0;
    events.filter((event) => event.event === "rpc:result").length < 9 &&
    attempt < 200;
    attempt++
  )
    await delay(10);
  assert.equal(
    events.filter((event) => event.event === "rpc:result").length,
    9,
  );
  let cursor = events.length;
  request("large", { large: true });
  const large = await waitForEvent(events, "rpc:result", cursor);
  assert.equal(large.status, 413);
  assert.equal(large.data.code, "REALTIME_HTTP_REQUIRED");
  assert.equal(socket.readyState, WebSocket.OPEN);
  cursor = events.length;
  request("normal", {});
  assert.equal((await waitForEvent(events, "rpc:result", cursor)).status, 200);
});

test("oversized dashboard events switch to HTTP snapshot retrieval without closing the socket", async (t) => {
  const { createServer } = await import("node:http");
  const { createRealtimeSockets } =
    await import("../../src/realtime/websocket.js");
  const server = createServer();
  let initialPayload = [];
  const realtime = createRealtimeSockets({
    students: new Map(),
    revokedClients: new Set(),
    transport: { snapshotSince: () => ({ events: initialPayload }) },
  });
  realtime.attach(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    realtime.close();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const { socket, events } = connect(
    t,
    base,
    "/api/dashboard/socket?snapshotFallback=1",
  );
  const ready = await waitForEvent(events, "realtime:ready");
  assert.ok(ready.actions.includes("ping"));
  assert.ok(!ready.actions.includes("attachment"));
  realtime.emit("online-questions", "x".repeat(4 * 1024 * 1024));
  await waitForEvent(events, "realtime:snapshot-required");
  assert.equal(socket.readyState, WebSocket.OPEN);
  realtime.emit("work:changed", { seatId: "seat-1" });
  await waitForEvent(events, "realtime:invalidate");
  assert.equal(
    events.some((event) => event.event === "work:changed"),
    false,
  );

  initialPayload = [
    { event: "online-questions", payload: "x".repeat(4 * 1024 * 1024) },
  ];
  const initial = connect(t, base, "/api/dashboard/socket?snapshotFallback=1");
  await waitForEvent(initial.events, "realtime:snapshot-required");
  assert.equal(initial.socket.readyState, WebSocket.OPEN);
  assert.equal(
    initial.events.some((event) => event.event === "realtime:ready"),
    false,
  );
});

test("authenticated Chrome companion socket receives wake on TA actions and screen share start", async (t) => {
  const [local] = await setup(t);
  const client = makeClient(t, local);
  const student = { seatId: "online-1", clientId: randomUUID() };
  const registration = await client.post("student/connect", {
    seatNumber: 1,
    attendanceMode: "online",
    chromeOwner: true,
    clientId: student.clientId,
  });
  assert.equal(registration.status, 200);
  const { runId } = registration.data;
  const headers = authHeaders("heartbeat", student, runId);
  const { events } = connect(
    t,
    local,
    "/api/student/companion-socket",
    headers,
  );
  await waitForEvent(events, "wake");

  const question = await client.post("student/questions/send", {
    ...student,
    text: "companion wake question",
  });
  assert.equal(question.status, 200);
  const before = events.length;
  assert.equal(
    (
      await client.post("dashboard/questions/answer", {
        id: question.data.question.id,
        text: "companion wake answer",
      })
    ).status,
    200,
  );
  await waitForEvent(events, "wake", before);
  assert.equal(
    (await client.post("student/chrome/screen-share/request", student)).status,
    200,
  );
  const { events: snapshotEvents } = await (
    await fetch(local + "/api/dashboard/snapshot")
  ).json();
  const seatSessionId = snapshotEvents
    .find(({ event }) => event === "students")
    .payload.find((seat) => seat.seatId === student.seatId).sessionId;
  const acceptanceEventIndex = events.length;
  assert.equal(
    (
      await client.post("dashboard/screen-share/request", {
        seatId: student.seatId,
        sessionId: seatSessionId,
        accept: true,
      })
    ).status,
    200,
  );
  await waitForEvent(events, "wake", acceptanceEventIndex);
  const shareInvite = (await client.post("student/chrome/state", student)).data
    .screenShareInvite;
  assert.ok(shareInvite);
  const beforeShareStart = events.length;
  const started = await client.post("student/chrome/screen-share/start", {
    ...student,
    invite: shareInvite,
  });
  assert.equal(started.status, 200);
  await waitForEvent(events, "wake", beforeShareStart);
  const activeState = (await client.post("student/chrome/state", student)).data;
  assert.equal(activeState.screenShareRequestState, "active");
  assert.equal(activeState.screenShareId, started.data.shareId);
});

test("shutdown closes active WebSockets, rejects new work, and logs completion once", async (t) => {
  const logs = [];
  const server = createLectureServer({ logger: (entry) => logs.push(entry) });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    if (server.listening) server.close();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const { socket, events } = connect(t, url, "/api/dashboard/socket");
  await waitForEvent(events, "realtime:ready");
  const client = makeClient(t, url);
  const student = { seatId: "online-1", clientId: randomUUID() };
  const registration = await client.post("student/connect", {
    seatNumber: 1,
    attendanceMode: "online",
    chromeOwner: true,
    clientId: student.clientId,
  });
  assert.equal(registration.status, 200);
  const studentHeaders = authHeaders("heartbeat", student, registration.data.runId);
  const studentSocket = connect(
    t,
    url,
    "/api/student/companion-socket",
    studentHeaders,
  );
  await waitForEvent(studentSocket.events, "wake");
  const socketClosed = once(socket, "close");
  const studentClosed = once(studentSocket.socket, "close");
  server.closeEventStreams();
  server.closeEventStreams();
  const [code] = await socketClosed;
  assert.equal(code, 1001);
  const [studentCode, studentReason] = await studentClosed;
  assert.equal(studentCode, 4001);
  assert.equal(studentReason.toString("utf8"), "SERVER_SHUTDOWN");
  const response = await fetch(url + "/api/health");
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "SERVER_CLOSING");
  const serverClosed = once(server, "close");
  server.close();
  await serverClosed;
  assert.equal(
    logs.filter((entry) => entry.event === "server_stopped").length,
    1,
  );
  assert.equal(
    logs.some(
      (entry) => entry.code === "SERVER_CLOSING" && entry.level === "error",
    ),
    false,
  );
});
