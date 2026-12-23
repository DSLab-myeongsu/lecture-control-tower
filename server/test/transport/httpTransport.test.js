import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createLectureServer, fetch } from "../../test-support/studentAuth.js";

async function setup(t) {
  const server = createLectureServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const clientId = randomUUID();
  const dashboardId = randomUUID();
  async function post(
    role,
    action,
    body,
    {
      id = randomUUID(),
      runId,
      identity = role === "student" ? clientId : dashboardId,
    } = {},
  ) {
    const response = await fetch(`${base}/api/${role}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, clientId: identity, runId, body }),
    });
    return { status: response.status, data: await response.json() };
  }
  return { base, post, clientId, dashboardId };
}

test("HTTP heartbeat, session ownership, run ID and idempotent help request", async (t) => {
  const { post, clientId } = await setup(t);
  const student = { seatId: "seat-1", clientId };
  const registration = await post("student", "connect", student);
  assert.equal(registration.status, 200);
  const runId = registration.data.runId;
  assert.equal(
    (await post("student", "heartbeat", student, { runId })).status,
    200,
  );
  assert.equal(
    (await post("student", "heartbeat", student, { runId: randomUUID() }))
      .status,
    409,
  );
  assert.equal(
    (await post("student", "heartbeat", student, { identity: randomUUID() }))
      .status,
    403,
  );
  const id = randomUUID();
  const first = await post("student", "help-request", student, { id, runId });
  const repeated = await post("student", "help-request", student, {
    id,
    runId,
  });
  assert.deepEqual(first, repeated);
  assert.equal(
    (
      await post(
        "dashboard",
        "help-requests/start",
        {
          id: first.data.request.id,
          expectedRevision: first.data.request.revision,
        },
        { runId },
      )
    ).status,
    200,
  );
  assert.equal(
    (await post("student", "heartbeat", student, { runId })).data
      .helpRequestStatus,
    "in_progress",
  );
  assert.equal(
    (await post("dashboard", "ping", { seatId: student.seatId }, { runId }))
      .status,
    200,
  );
  assert.ok(
    (await post("student", "heartbeat", student, { runId })).data.pingId,
  );
  assert.equal(
    (await post("student", "disconnect", student, { runId })).status,
    200,
  );
  assert.equal(
    (await post("student", "heartbeat", student, { runId })).status,
    404,
  );
});

test("WebSocket reconnect receives initial state and legacy SSE is retired", async (t) => {
  const { base, post, clientId, dashboardId } = await setup(t);
  assert.equal(
    (await fetch(`${base}/api/dashboard/events?clientId=${dashboardId}`))
      .status,
    404,
  );
  await post("student", "connect", { seatId: "seat-1", clientId });
  const { default: WebSocket } = await import("ws");
  for (let attempt = 0; attempt < 2; attempt++) {
    const events = [];
    const socket = new WebSocket(
      base.replace("http:", "ws:") + "/api/dashboard/socket",
    );
    t.after(() => socket.terminate());
    await new Promise((resolve, reject) => {
      socket.on("error", reject);
      socket.on("message", (bytes) => {
        const event = JSON.parse(bytes);
        events.push(event);
        if (event.event === "realtime:ready") resolve();
      });
    });
    assert.ok(events.some((event) => event.event === "server-run"));
    assert.ok(
      events
        .find((event) => event.event === "students")
        .payload.some((student) => student.seatId === "seat-1"),
    );
    socket.terminate();
  }
});
