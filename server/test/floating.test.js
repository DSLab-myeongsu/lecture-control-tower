import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { createLectureServer } from "../test-support/studentAuth.js";
import { makeClient } from "../test-support/httpClient.js";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const {
  pairFloating,
} = require("../../student-extension/src/network/floatingSession.js");
const image = "data:image/jpeg;base64,/9j/2Q==";
async function setup(t, options = {}) {
  const server = createLectureServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const { post } = makeClient(t, base);
  const a = { seatId: "seat-1", clientId: randomUUID() };
  const b = { seatId: "seat-2", clientId: randomUUID() };
  const joined = await post("student/connect", {
    ...a,
    floating: true,
    ...options,
  });
  assert.equal(joined.status, 200);
  assert.equal(
    (await post("student/connect", { ...b, floating: true })).status,
    200,
  );
  const state = async (who = a) =>
    (await post("student/floating/state", who)).data;
  return { base, post, a, b, state, runId: joined.data.runId };
}
test("floating feedback is independent, call attachments are temporary, notes are private", async (t) => {
  const { a, state, post } = await setup(t);
  assert.equal(
    (await post("student/floating/signal", { ...a, level: "red" })).status,
    200,
  );
  const status = await state();
  assert.equal(status.signal, "red");
  assert.deepEqual(status.calls, []);
  const call = await post("student/help-request", { ...a, image });
  assert.equal(call.status, 200, JSON.stringify(call.data));
  const { id, attached } = call.data.request;
  assert.ok(attached);
  assert.equal((await post("dashboard/attachment", { id })).data.image, image);
  assert.equal(
    (await post("dashboard/help-requests/start", { id, expectedRevision: 1 }))
      .status,
    200,
  );
  assert.equal(
    (
      await post("dashboard/help-requests/complete", {
        id,
        expectedRevision: 2,
        notes: "staff only",
      })
    ).status,
    200,
  );
  assert.equal((await post("dashboard/attachment", { id })).status, 404);
  const end = await state();
  assert.equal(end.calls[0].status, "completed");
  assert.ok(!JSON.stringify(end).includes("staff only"));
});
test("onsite practice, private replies, anonymous professor questions and cancellation", async (t) => {
  const { post, a, b, state } = await setup(t);
  const practice = { ...a, kind: "question", image, text: "help" };
  const p = await post("student/floating/question", practice);
  assert.equal(p.status, 200, JSON.stringify(p.data));
  const id = p.data.question.id;
  assert.equal((await post("dashboard/attachment", { id })).data.image, image);
  assert.equal(
    (await post("student/floating/cancel", { ...b, id })).status,
    404,
  );
  assert.equal(
    (await post("student/floating/cancel", { ...a, id })).status,
    200,
  );
  assert.equal((await post("dashboard/attachment", { id })).status, 404);
  assert.equal(
    (
      await post("student/floating/question", {
        ...practice,
        kind: "professor",
      })
    ).status,
    400,
  );
  const q = await post("student/floating/question", {
    ...a,
    kind: "professor",
    text: "why",
    anonymous: true,
  });
  assert.equal(q.data.question.seatId, "anonymous");
  assert.equal(q.data.question.clientId, undefined);
  assert.equal(
    (
      await post("dashboard/questions/answer", {
        id: q.data.question.id,
        text: "ok",
      })
    ).status,
    200,
  );
  assert.equal((await state()).questions[0].answer, "ok");
  assert.deepEqual((await state(b)).questions, []);
});
test("editor joins without a second seat and never disconnects the floating client", async (t) => {
  const { base, a, state, post, runId } = await setup(t);
  const host = randomUUID(),
    ticket = { ...(await state()).ticket, ...a, runId };
  const editor = await pairFloating(base, ticket, host);
  await assert.rejects(pairFloating(base, ticket, randomUUID()));
  const send = async (action, hostId = host) =>
    fetch(base + "/api/student/" + action, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + editor.sessionToken,
        "X-LCT-Host-Id": hostId,
        "X-LCT-Seat-Id": a.seatId,
        "X-LCT-Client-Id": a.clientId,
        "X-LCT-Run-Id": runId,
      },
      body: JSON.stringify({
        id: randomUUID(),
        clientId: a.clientId,
        runId,
        body: a,
      }),
    });
  assert.equal((await state()).editorConnected, true);
  assert.equal((await send("heartbeat", randomUUID())).status, 403);
  assert.equal((await send("heartbeat")).status, 200);
  assert.equal((await send("work:sync")).status, 200);
  assert.equal((await send("floating/state")).status, 403);
  await post("student/help-request", a);
  assert.equal((await send("suspend")).status, 200);
  assert.equal((await state()).editorConnected, false);
  assert.equal((await state()).calls.length, 1);
  assert.equal((await send("heartbeat")).status, 403);
  assert.equal((await post("student/disconnect", a)).status, 200);
});
test("30 local seats send simultaneous signals and questions without mixing replies", async (t) => {
  const { post } = await setup(t);
  const seats = Array.from({ length: 30 }, (_, i) => ({
    seatId: "seat-" + (i + 3),
    clientId: randomUUID(),
  }));
  await Promise.all(
    seats.map(async (seat, i) => {
      const joined = await post("student/connect", { ...seat, floating: true });
      assert.equal(joined.status, 200);
      const level = ["green", "yellow", "red"][i % 3];
      assert.equal(
        (await post("student/floating/signal", { ...seat, level })).status,
        200,
      );
      const kind = i % 2 ? "question" : "professor";
      const text = "테스트 " + i;
      const response = await post("student/floating/question", {
        ...seat,
        text,
        kind,
        anonymous: kind === "professor",
      });
      assert.equal(response.status, 200);
      const id = response.data.question.id;
      assert.equal(
        (await post("dashboard/questions/answer", { id, text: "답변 " + i }))
          .status,
        200,
      );
      const { data } = await post("student/floating/state", seat);
      assert.equal(data.signal, level);
      assert.equal(data.calls.length, 0);
      assert.equal(data.questions.length, 1);
      assert.equal(data.questions[0].answer, "답변 " + i);
      assert.equal((await post("student/disconnect", seat)).status, 200);
    }),
  );
});

test("floating opt-in pairs once and stopping sharing detaches the editor", async (t) => {
  const { editor, post, state, a, beat } = await withEditor(t, {
    share: true,
    ai: false,
  });
  assert.equal(editor.floatingShare, true);
  assert.equal(editor.floatingAi, false);
  await beat();
  assert.equal((await state()).editorConnected, true);
  assert.equal(
    (await post("student/floating/sharing", { ...a, share: false, ai: false }))
      .status,
    200,
  );
  const stopped = await state();
  assert.equal(stopped.editorConnected, false);
  assert.equal(stopped.ticket, null);
  await assert.rejects(beat());
  assert.equal((await post("student/help-request", a)).status, 200);
});
async function withEditor(t, options) {
  const context = await setup(t, options);
  const { a, base, state, runId } = context;
  const host = randomUUID(),
    editor = await pairFloating(
      base,
      { ...(await state()).ticket, ...a, runId },
      host,
    );
  async function send(action, extra) {
    const r = await fetch(base + "/api/student/" + action, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + editor.sessionToken,
        "X-LCT-Host-Id": host,
        "X-LCT-Seat-Id": a.seatId,
        "X-LCT-Client-Id": a.clientId,
        "X-LCT-Run-Id": runId,
      },
      body: JSON.stringify({
        id: randomUUID(),
        clientId: a.clientId,
        runId,
        body: { ...a, ...extra },
      }),
    });
    assert.equal(r.status, 200, action);
    return r.json();
  }
  return {
    ...context,
    editor,
    send,
    beat: (share = true, ready = true) =>
      send("heartbeat", { workSharingAllowed: share, helpCaptureReady: ready }),
  };
}
test("closing the floating workspace clears the live view and keeps its snapshots in history", async (t) => {
  const { base, beat, send, state } = await withEditor(t, { share: true });
  const work = (query) =>
    fetch(base + "/api/dashboard/work-snapshots?seatId=seat-1&" + query).then(
      (response) => response.json(),
    );
  const capture = async () => {
    const snapshot = {
      dashboardVersion: 1,
      id: randomUUID(),
      capturedAt: new Date().toISOString(),
      trigger: "connected",
    };
    const result = await send("work:sync", { workSnapshots: [snapshot] });
    assert.deepEqual(result.acknowledgedSnapshotIds, [snapshot.id]);
    return snapshot.id;
  };
  await beat();
  const first = await capture();
  const before = await work("view=list");
  assert.equal(before.liveWorkspace.snapshotId, first);

  await beat(false, false);
  assert.equal((await state()).editorConnected, true);
  assert.equal((await state()).helpCaptureReady, false);
  const closed = await work("view=list");
  assert.equal(closed.liveWorkspace.snapshotId, null);
  assert.ok(closed.liveWorkspace.revision > before.liveWorkspace.revision);
  assert.ok(closed.items.some((item) => item.id === first));
  assert.equal(
    (
      await work(
        "view=detail&sessionId=" + closed.sessionId + "&snapshotId=" + first,
      )
    ).id,
    first,
  );

  await beat();
  assert.equal((await work("view=list")).liveWorkspace.snapshotId, null);
  const second = await capture();
  assert.equal((await work("view=list")).liveWorkspace.snapshotId, second);
  const events = await work(
    "view=sync&sessionId=" + closed.sessionId + "&after=0",
  );
  assert.deepEqual(
    events.items.map(({ id, live }) => [id, live]),
    [
      [first, false],
      [second, true],
    ],
  );
});

test(
  "floating help wakes the paired VS Code socket and detaching closes only the editor",
  { timeout: 5000 },
  async (t) => {
    const { a, base, runId, editor, send, beat, post, state } =
      await withEditor(t);
    await beat();
    const ws = new WebSocket(
      base.replace("http:", "ws:") + "/api/student/socket",
      {
        headers: {
          Authorization: "Bearer " + editor.sessionToken,
          "X-LCT-Host-Id": editor.extensionHostId,
          "X-LCT-Seat-Id": a.seatId,
          "X-LCT-Client-Id": a.clientId,
          "X-LCT-Run-Id": runId,
        },
      },
    );
    t.after(() => ws.terminate());
    assert.equal(JSON.parse((await once(ws, "message"))[0]).event, "wake");
    const wake = once(ws, "message");
    const call = await post("student/help-request", a);
    assert.equal(JSON.parse((await wake)[0]).event, "wake");
    assert.ok(call.data.request.captureSnapshotId);
    assert.equal(
      (await beat()).helpCaptureId,
      call.data.request.captureSnapshotId,
    );
    const closed = once(ws, "close");
    await send("suspend", {});
    await closed;
    assert.equal((await state()).editorConnected, false);
  },
);
test("paired floating help captures unsaved work once, then pins it to that call and shows receipt", async (t) => {
  const { base, a, beat, editor, send, state, post } = await withEditor(t, {
    share: true,
    ai: false,
  });
  const {
    setup: mockVS,
    waitFor,
  } = require("../../student-extension/test-support/vscodeHarness.cjs");
  const {
    captureFloatingHelp,
  } = require("../../student-extension/src/network/floatingSession.js");
  const env = mockVS();
  const queued = [];
  const collector = env.load("workSnapshots.js").createWorkSnapshots({
    aiAnalysisAllowed: false,
    liveUpdates: true,
    deliveryQueue: { enqueue: (s) => queued.push(s), pending: () => queued },
  });
  t.after(() => collector.dispose());
  await collector.initialize();
  await waitFor(() => collector.pending().length > 0);
  env.setText("print('edited')");
  env.events.edit({ document: env.doc, contentChanges: [{}] });
  await waitFor(() => queued.some((s) => s.trigger === "live_update"), 4000);
  const live = queued.find((s) => s.trigger === "live_update");
  assert.equal(live.sources[0].content, "print('edited')");
  assert.deepEqual(
    (
      await send("work:sync", {
        workSnapshots: [live],
        aiAnalysisAllowed: false,
      })
    ).acknowledgedSnapshotIds,
    [live.id],
  );
  env.setText("print('not saved')");
  editor.workSharingAllowed = true;
  editor.workSnapshots = collector;
  assert.equal((await beat()).helpCaptureId, null);
  assert.equal((await state()).helpCaptureReady, true);
  const call = (await post("student/help-request", a)).data.request;
  assert.ok(call.floatingCapture && call.captureSnapshotId);
  assert.equal(
    (await post("student/help-request", a)).data.request.id,
    call.id,
  );
  const list = async () =>
    (
      await fetch(
        base + "/api/dashboard/work-snapshots?view=list&seatId=seat-1",
      )
    ).json();
  const statuses = [];
  await makeClient(t, base).dashboard((e) =>
    e.on("students", (students) =>
      statuses.push(
        students.find((s) => s.seatId === a.seatId)?.helpCapture?.status,
      ),
    ),
  );
  await waitFor(() => statuses.includes("pending"));
  for (let i = 0; i < 2; i++) {
    const packet = await beat();
    assert.equal(packet.activeHelpRequestId, call.id);
    assert.equal(packet.helpCaptureId, call.captureSnapshotId);
    captureFloatingHelp(editor, packet, () => assert.fail("capture failed"));
  }
  await waitFor(() =>
    collector.pending().some((s) => s.id === call.captureSnapshotId),
  );
  const captures = collector
    .pending()
    .filter((s) => s.trigger === "help_requested");
  assert.equal(captures.length, 1);
  assert.equal(captures[0].sources[0].content, "print('not saved')");
  const stored = await send("work:sync", {
    workSnapshots: captures,
    aiAnalysisAllowed: false,
  });
  assert.deepEqual(stored.acknowledgedSnapshotIds, [call.captureSnapshotId]);
  await waitFor(() => statuses.includes("received"));
  const work = await list();
  assert.equal(work.aiAllowed, false);
  assert.equal(work.items[0].id, call.captureSnapshotId);
  const detail = await fetch(
    base +
      "/api/dashboard/work-snapshots?seatId=seat-1&view=detail&sessionId=" +
      work.sessionId +
      "&snapshotId=" +
      call.captureSnapshotId,
  );
  assert.equal(detail.status, 200);
  assert.match(await detail.text(), /not saved/);
  assert.equal((await beat()).helpCaptureId, null);
});
test("no retrospective capture on missing consent, unsupported collector, cancellation or detach", async (t) => {
  const { a, post, send, state, beat } = await withEditor(t);
  for (const [share, ready] of [
    [false, true],
    [true, false],
  ]) {
    await beat(share, ready);
    assert.equal((await state()).helpCaptureReady, false);
    const call = (await post("student/help-request", a)).data.request;
    assert.equal(call.captureSnapshotId, null);
    assert.equal((await beat()).helpCaptureId, null);
    assert.equal(
      (await post("student/help-cancel", { ...a, id: call.id })).status,
      200,
    );
  }
  const call = (await post("student/help-request", a)).data.request;
  assert.ok((await beat()).helpCaptureId);
  await post("student/help-cancel", { ...a, id: call.id });
  assert.equal((await beat()).helpCaptureId, null);
  const next = (await post("student/help-request", a)).data.request;
  assert.notEqual(next.captureSnapshotId, call.captureSnapshotId);
  await send("suspend", {});
  assert.equal((await state()).helpCaptureReady, false);
  assert.ok(
    (await state()).calls.some(
      (c) => c.id === next.id && c.status === "pending",
    ),
  );
});
test("optional image failure never removes the call; only owner can attach while active", async (t) => {
  const { a, b, post, state } = await setup(t);
  const { id } = (await post("student/help-request", a)).data.request;
  const attach = (owner, picture) =>
    post("student/floating/help-image", { ...owner, id, image: picture });
  assert.equal((await attach(a, "bad")).status, 400);
  assert.equal((await attach(b, image)).status, 404);
  assert.equal((await state()).calls[0].id, id);
  assert.equal((await attach(a, image)).status, 200);
  assert.equal((await state()).calls[0].attached, true);
  assert.equal((await post("dashboard/attachment", { id })).data.image, image);
  await post("student/help-cancel", { ...a, id });
  assert.equal((await attach(a, image)).status, 404);
  assert.equal((await post("dashboard/attachment", { id })).status, 404);
});

test("30 concurrent calls stay visible even when separate screen uploads are rejected", async (t) => {
  const { post } = await setup(t);
  const seats = Array.from({ length: 30 }, (_, i) => ({
    seatId: "seat-" + (i + 3),
    clientId: randomUUID(),
  }));
  await Promise.all(
    seats.map(async (seat) =>
      assert.equal(
        (await post("student/connect", { ...seat, floating: true })).status,
        200,
      ),
    ),
  );
  const calls = await Promise.all(
    seats.map(
      async (seat) => (await post("student/help-request", seat)).data.request,
    ),
  );
  assert.equal(new Set(calls.map((c) => c.id)).size, 30);
  await Promise.all(
    seats.map(async (seat, i) => {
      const result = await post("student/floating/help-image", {
        ...seat,
        id: calls[i].id,
        image: "invalid",
      });
      assert.equal(result.status, 400);
      const state = (await post("student/floating/state", seat)).data;
      assert.deepEqual(
        state.calls.map((c) => c.id),
        [calls[i].id],
      );
    }),
  );
});
