import { makeClient } from "../../test-support/httpClient.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createLectureServer, fetch } from "../../test-support/studentAuth.js";
import { loadConfig } from "../../src/config.js";

test("Tunnel configuration validates loopback and distinct port with a separate student access code", () => {
  assert.equal(loadConfig({ STUDENT_ACCESS_CODE: "test" }).tunnelPort, 0);
  const config = loadConfig({
    STUDENT_ACCESS_CODE: "test",
    TUNNEL_PORT: "3001",
  });
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.tunnelPort, 3001);
  assert.equal(config.tunnelEnabled, true);
  assert.equal(
    loadConfig({ STUDENT_ACCESS_CODE: "test" }).tunnelEnabled,
    false,
  );
  assert.throws(
    () => loadConfig({ STUDENT_ACCESS_CODE: "test", TUNNEL_PORT: "3000" }),
    /TUNNEL_PORT/,
  );
  assert.throws(
    () =>
      loadConfig({
        STUDENT_ACCESS_CODE: "test",
        TUNNEL_PORT: "3001",
        HOST: "0.0.0.0",
      }),
    /loopback/,
  );
});

test(
  "Cloudflare origin isolates dashboard and supports authenticated student connections and screen sharing",
  { timeout: 10000 },
  async (t) => {
    const server = createLectureServer({ tunnelEnabled: true });
    const tunnel = server.studentTunnelServer;
    server.listen(0, "127.0.0.1");
    tunnel.listen(0, "127.0.0.1");
    await Promise.all([once(server, "listening"), once(tunnel, "listening")]);
    t.after(() => {
      server.closeEventStreams();
      server.close();
      server.closeAllConnections();
    });
    const localUrl = `http://127.0.0.1:${server.address().port}`;
    const tunnelUrl = `http://127.0.0.1:${tunnel.address().port}`;
    // cloudflared가 HTTPS 요청을 로컬 HTTP로 전달하는 형태를 재현한다.
    const proxyHeaders = {
      Host: "lecture-test.trycloudflare.com",
      "X-Forwarded-Proto": "https",
    };
    const student = { seatId: "online-1", clientId: randomUUID() };
    const connectBody = {
      seatNumber: 1,
      attendanceMode: "online",
      clientId: student.clientId,
    };
    function request(base, path, body, headers = {}) {
      return fetch(`${base}${path}`, {
        headers: {
          ...headers,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined
          ? {}
          : { method: "POST", body: JSON.stringify(body) }),
      });
    }
    const health = await request(tunnelUrl, "/api/health", undefined, {
      "X-Forwarded-Proto": "https",
    });
    const healthData = await health.json();
    assert.equal(healthData.ok, true);
    assert.equal(healthData.service, "lecture-control-tower");
    assert.ok(healthData.runId);
    assert.equal((await request(tunnelUrl, "/api/health")).status, 403);
    assert.equal(
      (await request(tunnelUrl, "/", undefined, proxyHeaders)).status,
      403,
    );
    for (const path of [
      "/api/dashboard/events",
      "/api/dashboard/logs",
      "/api/dashboard/work-snapshots",
      "/api/student/../dashboard/logs",
    ]) {
      assert.equal(
        (await request(tunnelUrl, path, undefined, proxyHeaders)).status,
        403,
      );
    }
    assert.equal(
      (
        await request(localUrl, "/api/dashboard/logs", undefined, {
          "X-Forwarded-Proto": "https",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await request(tunnelUrl, "/api/student/connect", connectBody, {
          "X-Forwarded-Proto": "http",
        })
      ).status,
      403,
    );
    const external = makeClient(t, tunnelUrl, { extraHeaders: proxyHeaders });
    const local = makeClient(t, localUrl);
    await assert.rejects(external.dashboard());
    const registered = await external.post("student/connect", connectBody);
    assert.equal(registered.status, 200);
    assert.equal(registered.data.seatId, student.seatId);
    assert.equal(
      (
        await external.post("student/connect", {
          ...connectBody,
          clientId: randomUUID(),
        })
      ).status,
      409,
    );
    assert.notEqual(
      (
        await external.post("student/work:sync", {
          ...student,
          clientId: randomUUID(),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await request(
          tunnelUrl,
          "/api/student/connect",
          connectBody,
          proxyHeaders,
        )
      ).status,
      401,
    );
    const viewer = await local.dashboard();
    assert.equal(
      (
        await local.post("dashboard/screen-share/request", {
          seatId: student.seatId,
        })
      ).status,
      200,
    );
    assert.ok(
      (await external.post("student/work:sync", student)).data
        .screenShareInvite,
    );
    const { shareId } = (
      await external.post("student/screen-share/start", student)
    ).data;
    viewer.emit("screen:subscribe", student.seatId);
    await local.post("dashboard/ping", { seatId: student.seatId });
    const frame = Buffer.alloc(825000, 1);
    frame[0] = 255;
    frame[1] = 216;
    frame[frame.length - 2] = 255;
    frame[frame.length - 1] = 217;
    const displayed = once(viewer, "screen:frame");
    assert.equal(
      (
        await external.post("student/screen-share/frame", {
          ...student,
          shareId,
          frame,
        })
      ).status,
      200,
    );
    assert.deepEqual((await displayed)[0].frame, frame);
    assert.equal(
      (
        await external.post("student/screen-share/stop", {
          ...student,
          shareId,
        })
      ).status,
      200,
    );
    assert.equal(
      (await external.post("student/disconnect", student)).status,
      200,
    );
    assert.equal((await request(localUrl, "/api/dashboard/logs")).status, 200);
  },
);
