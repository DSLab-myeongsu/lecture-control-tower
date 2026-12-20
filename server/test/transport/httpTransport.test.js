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

test("SSE reconnect receives initial state and only local dashboards may subscribe", async (t) => {
  const { base, post, clientId, dashboardId } = await setup(t);
  const abort = new AbortController();
  t.after(() => abort.abort());
  const url = `${base}/api/dashboard/events?clientId=${dashboardId}`;
  assert.equal(
    (await fetch(url, { headers: { "X-Forwarded-Proto": "https" } })).status,
    403,
  );
  await post("student", "connect", { seatId: "seat-1", clientId });
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(url, { signal: abort.signal });
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: activity-logs-changed")) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      text += decoder.decode(value, { stream: true });
    }
    assert.match(text, /event: server-run/);
    assert.match(text, /event: students\ndata: .*seat-1/);
    await reader.cancel();
  }
});
