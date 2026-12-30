import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { tunnelRequest } from "../../test-support/tunnelRequest.js";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLectureServer,
  TEST_ACCESS_CODE,
} from "../../test-support/studentAuth.js";
import { makeClient } from "../../test-support/httpClient.js";
import { loadConfig } from "../../src/config.js";

const accessCode = "2027-TA";
const host = "dslab-teaching-assistant.com";
const proxyHeaders = { Host: host, "X-Forwarded-Proto": "https" };

async function setup(t, configuredAccessCode = accessCode) {
  const configuredHeaders = {
    ...proxyHeaders,
  };
  const dist = await mkdtemp(join(tmpdir(), "lct-remote-test-"));
  await mkdir(join(dist, "assets"));
  await writeFile(
    join(dist, "index.html"),
    '<html><script src="/assets/index-test.js"></script></html>',
  );
  await writeFile(
    join(dist, "assets", "index-test.js"),
    "console.log('test');",
  );
  await writeFile(join(dist, ".env"), "DO_NOT_SERVE=true");
  const server = createLectureServer({
    dashboardAccessCode: configuredAccessCode,
    dashboardDistDirectory: dist,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeEventStreams();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    await rm(dist, { recursive: true, force: true });
  });
  const localUrl = `http://127.0.0.1:${server.address().port}`;
  const studentUrl = localUrl,
    dashboardUrl = localUrl;

  const login = (code) =>
    tunnelRequest(dashboardUrl + "/dashboard-login", {
      method: "POST",
      headers: { ...proxyHeaders, Origin: `https://${host}` },
      body: new URLSearchParams({ accessCode: code }),
    });
  const authenticated = await login(configuredAccessCode);
  assert.equal(authenticated.status, 303);
  assert.equal(authenticated.headers.get("location"), "/");
  assert.match(
    authenticated.headers.get("set-cookie"),
    /; Path=\/; Secure; HttpOnly; SameSite=Strict$/,
  );
  configuredHeaders.Cookie = authenticated.headers
    .get("set-cookie")
    .split(";")[0];
  const authHeaders = configuredHeaders;
  const request = (path, init = {}) =>
    tunnelRequest(dashboardUrl + path, {
      ...init,
      headers: { ...configuredHeaders, ...init.headers },
    });
  const poll = async (previous) => {
    const query = previous
      ? new URLSearchParams({
          runId: previous.runId,
          cursor: String(previous.cursor),
        })
      : "";
    const response = await request(`/api/dashboard/snapshot?${query}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const action = async (name, body, initial, clientId = randomUUID()) =>
    request(`/api/dashboard/${name}`, {
      method: "POST",
      headers: {
        Origin: `https://${host}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        id: randomUUID(),
        clientId,
        runId: initial.runId,
        body,
      }),
    });
  return {
    localUrl,
    studentUrl,
    dashboardUrl,
    request,
    poll,
    action,
    login,
    authHeaders,
  };
}

test("single listener requires independent dashboard and student codes when configured", () => {
  assert.equal(loadConfig({ STUDENT_ACCESS_CODE: "s" }).port, 3000);
  assert.throws(
    () => loadConfig({ STUDENT_ACCESS_CODE: "s", DASHBOARD_ACCESS_CODE: "" }),
    /DASHBOARD_ACCESS_CODE/,
  );
  assert.throws(
    () => loadConfig({ STUDENT_ACCESS_CODE: "s", DASHBOARD_ACCESS_CODE: "s" }),
    /must differ/,
  );
  for (const code of ["a", "  조교 !#  ", "a".repeat(300)]) {
    assert.equal(
      loadConfig({ STUDENT_ACCESS_CODE: "s", DASHBOARD_ACCESS_CODE: code })
        .dashboardAccessCode,
      code,
    );
  }
});
test("remote dashboard accepts short, Unicode and long configured codes exactly", async (t) => {
  for (const code of ["a", "  조교 !#  ", "long!".repeat(100)]) {
    const { request, login } = await setup(t, code);
    assert.equal((await request("/")).status, 200);
    assert.equal((await login(code + " ")).status, 401);
  }
});

test("remote dashboard protects static files and all APIs; student and dashboard paths stay isolated", async (t) => {
  const { localUrl, studentUrl, dashboardUrl, request, authHeaders, login } =
    await setup(t);
  for (const path of [
    "/",
    "/assets/index-test.js",
    "/api/dashboard/snapshot",
    "/api/dashboard/logs",
    "/api/dashboard/error-analysis",
    "/api/dashboard/events",
    "/api/dashboard/screen-frame?seatId=online-1",
  ]) {
    const unauthenticated = await tunnelRequest(dashboardUrl + path, {
      headers: proxyHeaders,
    });
    assert.equal(unauthenticated.status, path === "/" ? 200 : 401, path);
    if (path === "/")
      assert.match(await unauthenticated.text(), /name="accessCode"/);
    assert.equal(
      (
        await request(path, {
          headers: {
            Cookie: "__Host-lct-dashboard=invalid",
          },
        })
      ).status,
      path === "/" ? 200 : 401,
    );
    assert.equal(
      (await request(path, { headers: { "X-Forwarded-Proto": "http" } }))
        .status,
      403,
    );
  }
  assert.equal((await login(TEST_ACCESS_CODE)).status, 401);
  assert.match(await (await request("/")).text(), /\/assets\/index-test.js/);
  assert.match(
    (await request("/assets/index-test.js")).headers.get("content-type"),
    /javascript/,
  );
  for (const path of [
    "/.env",
    "/src/index.js",
    "/data/student-telemetry",
    "/assets/../.env",
    "/assets/%2e%2e/.env",
  ]) {
    assert.equal((await request(path)).status, 404);
  }
  assert.notEqual((await request("/api/student/connect")).status, 200);
  assert.equal((await request("/api/health")).status, 200);
  assert.equal(
    (
      await request("/api/dashboard/logs", {
        headers: { Origin: "https://other.example" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request("/api/dashboard/snapshot", {
        headers: { "Sec-Fetch-Site": "cross-site" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request("/api/dashboard/ping", {
        method: "POST",
        headers: { Origin: "https://other.example" },
      })
    ).status,
    403,
  );
  assert.equal(
    (await request("/api/dashboard/ping", { method: "POST" })).status,
    403,
  );
  assert.equal((await request("/api/dashboard/logs")).status, 200);
  assert.equal(
    (
      await tunnelRequest(studentUrl + "/api/dashboard/snapshot", {
        headers: proxyHeaders,
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await tunnelRequest(localUrl + "/api/dashboard/logs", {
        headers: authHeaders,
      })
    ).status,
    200,
  );
  assert.equal((await fetch(localUrl + "/api/dashboard/logs")).status, 200);
});

test("six independent remote dashboards receive shared changes, reconnect and screen frames", async (t) => {
  const { localUrl, studentUrl, poll, request, action } = await setup(t);
  const students = makeClient(t, studentUrl, { extraHeaders: proxyHeaders });
  const local = makeClient(t, localUrl);
  const localViewer = await local.dashboard();
  const first = await Promise.all(Array.from({ length: 6 }, () => poll()));
  assert.ok(
    first.every((result) => result.reset && result.runId === first[0].runId),
  );
  const localStudentEvent = once(localViewer, "students");
  const clientId = randomUUID();
  const registration = await students.post("student/connect", {
    seatNumber: 1,
    attendanceMode: "online",
    clientId,
  });
  assert.equal(registration.status, 200);
  const onlineStudent = { seatId: registration.data.seatId, clientId };
  await localStudentEvent;
  const next = await Promise.all(first.map(poll));
  for (const result of next) {
    assert.equal(result.reset, false);
    assert.ok(
      result.events.some(
        (event) =>
          event.event === "students" &&
          event.payload.some((seat) => seat.seatId === onlineStudent.seatId),
      ),
    );
  }
  const onsiteClientId = randomUUID();
  const onsiteRegistration = await students.post("student/connect", {
    seatNumber: 1,
    clientId: onsiteClientId,
  });
  assert.equal(onsiteRegistration.status, 200);
  const helpRequest = await students.post("student/help-request", {
    seatId: onsiteRegistration.data.seatId,
    clientId: onsiteClientId,
  });
  assert.equal(helpRequest.status, 200);
  const pending = await Promise.all(next.map(poll));
  assert.ok(
    pending.every((result) =>
      result.events.some(
        (event) =>
          event.event === "help-requests" &&
          event.payload.some(
            (request) => request.id === helpRequest.data.request.id,
          ),
      ),
    ),
  );
  assert.equal(
    (
      await action(
        "help-requests/start",
        {
          id: helpRequest.data.request.id,
          expectedRevision: helpRequest.data.request.revision,
        },
        next[0],
      )
    ).status,
    200,
  );
  const accepted = await Promise.all(pending.map(poll));
  assert.ok(
    accepted.every((result) =>
      result.events.some(
        (event) =>
          event.event === "help-requests" &&
          event.payload.some(
            (request) =>
              request.id === helpRequest.data.request.id &&
              request.status === "in_progress",
          ),
      ),
    ),
  );
  const share = await students.post(
    "student/screen-share/start",
    onlineStudent,
  );
  assert.equal(share.status, 200);
  const frame = Buffer.from([255, 216, 255, 217]);
  assert.equal(
    (
      await students.post("student/screen-share/frame", {
        ...onlineStudent,
        shareId: share.data.shareId,
        frame,
      })
    ).status,
    200,
  );
  const frameResults = await Promise.all(
    next.map(async () =>
      (
        await request(
          `/api/dashboard/screen-frame?seatId=${onlineStudent.seatId}`,
        )
      ).json(),
    ),
  );
  assert.ok(
    frameResults.every((result) => result.frame === frame.toString("base64")),
  );
  assert.equal(
    (
      await request(
        `/api/dashboard/screen-frame?seatId=${onlineStudent.seatId}&version=${encodeURIComponent(frameResults[0].version)}`,
      )
    ).status,
    204,
  );
  assert.equal(
    (
      await students.post("student/screen-share/stop", {
        ...onlineStudent,
        shareId: share.data.shareId,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await (
        await request(
          `/api/dashboard/screen-frame?seatId=${onlineStudent.seatId}`,
        )
      ).json()
    ).frame,
    null,
  );
  assert.equal(
    (await action("ping", { seatId: onlineStudent.seatId }, next[1])).status,
    200,
  );
  assert.ok(
    (await students.post("student/heartbeat", onlineStudent)).data.pingId,
  );
  const reconnected = await poll({
    runId: randomUUID(),
    cursor: next[0].cursor,
  });
  assert.equal(reconnected.reset, true);
  assert.equal(reconnected.runId, first[0].runId);
  assert.ok(
    reconnected.events.some(
      (event) =>
        event.event === "students" &&
        event.payload.some((seat) => seat.seatId === onlineStudent.seatId),
    ),
  );
});

test("dashboard login requires a same-origin HTTPS POST and never issues a cookie on rejection", async (t) => {
  const { dashboardUrl } = await setup(t);
  for (const headers of [
    proxyHeaders,
    { ...proxyHeaders, Origin: "https://other.example" },
    { ...proxyHeaders, Origin: `https://${host}`, "X-Forwarded-Proto": "http" },
  ]) {
    const rejected = await tunnelRequest(dashboardUrl + "/dashboard-login", {
      method: "POST",
      headers,
      body: new URLSearchParams({ accessCode }),
    });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers.get("set-cookie"), null);
  }
});

test("two authenticated remote WebSocket dashboards receive the same relay frame independently", async (t) => {
  const { studentUrl, dashboardUrl, authHeaders, poll, action, request } =
    await setup(t);
  const students = makeClient(t, studentUrl, { extraHeaders: proxyHeaders });
  const viewerHeaders = { ...authHeaders, Origin: `https://${host}` };
  const remoteClients = Array.from({ length: 2 }, () =>
    makeClient(t, dashboardUrl, { extraHeaders: viewerHeaders }),
  );
  const dashboards = await Promise.all(
    remoteClients.map((client) => client.dashboard()),
  );
  const clientId = randomUUID();
  const registration = await students.post("student/connect", {
    seatNumber: 2,
    attendanceMode: "online",
    clientId,
  });
  assert.equal(registration.status, 200);
  const student = { seatId: registration.data.seatId, clientId };
  const snapshot = await poll();
  const sessionId = snapshot.events
    .find(({ event }) => event === "students")
    .payload.find(({ seatId }) => seatId === student.seatId).sessionId;
  const share = await students.post("student/screen-share/start", student);
  assert.equal(share.status, 200);
  const shareId = share.data.shareId;
  const viewerIds = [randomUUID(), randomUUID()];
  const relayIds = [randomUUID(), randomUUID()];
  for (let index = 0; index < dashboards.length; index++) {
    dashboards[index].emit("screen:subscribe", student.seatId);
    assert.equal(
      (
        await action(
          "screen-share/signal",
          {
            seatId: student.seatId,
            sessionId,
            shareId,
            connectionId: relayIds[index],
            relayRequested: true,
          },
          snapshot,
          viewerIds[index],
        )
      ).status,
      200,
    );
  }
  assert.equal(
    (
      await students.post("student/screen-share/signal", {
        ...student,
        shareId,
      })
    ).data.relayRequested,
    true,
  );
  const frame = Buffer.from([255, 216, 1, 255, 217]);
  const received = Promise.all(
    dashboards.map((dashboard) =>
      once(dashboard, "screen:frame-available", {
        signal: AbortSignal.timeout(5000),
      }),
    ),
  );
  assert.equal(
    (
      await students.post("student/screen-share/frame", {
        ...student,
        shareId,
        frame,
      })
    ).status,
    200,
  );
  for (const [payload] of await received)
    assert.equal(payload.seatId, student.seatId);
  // 각 알림을 수신한 조교가 운영 도메인의 프레임 조회 API를 독립적으로 호출한다.
  const frames = await Promise.all(
    dashboards.map(() =>
      request(`/api/dashboard/screen-frame?seatId=${student.seatId}`, {
        headers: { Accept: "image/jpeg" },
      }),
    ),
  );
  for (const response of frames) {
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), frame);
  }

  assert.equal(
    (
      await action(
        "screen-share/signal",
        {
          seatId: student.seatId,
          sessionId,
          shareId,
          connectionId: relayIds[0],
          close: true,
        },
        snapshot,
        viewerIds[0],
      )
    ).status,
    200,
  );
  dashboards[0].emit("screen:subscribe", null);
  assert.equal(
    (
      await students.post("student/screen-share/signal", {
        ...student,
        shareId,
      })
    ).data.relayRequested,
    true,
  );
  const jpeg = await request(
    `/api/dashboard/screen-frame?seatId=${student.seatId}`,
    {
      headers: { Accept: "image/jpeg" },
    },
  );
  assert.equal(jpeg.status, 200);
  assert.deepEqual(Buffer.from(await jpeg.arrayBuffer()), frame);
});
