import { makeClient } from "../../test-support/httpClient.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../../src/config.js";
import { createLectureServer, fetch } from "../../test-support/studentAuth.js";

function externalIPv4() {
  try {
    return Object.values(networkInterfaces())
      .flat()
      .find((address) => address.family === "IPv4" && !address.internal);
  } catch (error) {
    if (error.code !== "ERR_SYSTEM_ERROR") throw error;
    return undefined;
  }
}

// 실제 외부 IPv4가 없는 환경에서도 운영 서버의 HTTP 접근 정책을 검증한다.
// 테스트 전용 표시로 소켓의 원격 주소만 대체하며 실제 요청 처리기는 그대로 사용한다.
function networkEndpoint(t, server, externalAddress) {
  const localUrl = `http://127.0.0.1:${server.address().port}`;
  if (externalAddress) {
    return {
      localUrl,
      networkUrl: `http://${externalAddress.address}:${server.address().port}`,
      externalHeaders: {},
    };
  }
  t.diagnostic(
    "No external IPv4 available; using simulated remote socket address",
  );
  const originalAddresses = new WeakMap();
  const header = "x-lct-test-external-peer";
  server.prependListener("request", (request) => {
    const socket = request.socket;
    if (!originalAddresses.has(socket))
      originalAddresses.set(socket, socket.remoteAddress);
    Object.defineProperty(socket, "remoteAddress", {
      configurable: true,
      value: request.headers[header]
        ? "192.0.2.10"
        : originalAddresses.get(socket),
    });
    delete request.headers[header];
  });
  return { localUrl, networkUrl: localUrl, externalHeaders: { [header]: "1" } };
}

test(
  "student endpoints accept non-loopback connections while the dashboard stays local",
  { timeout: 10000 },
  async (t) => {
    const { host, port } = loadConfig({
      STUDENT_ACCESS_CODE: "test",
      PORT: "0",
      HOST: "0.0.0.0",
    });
    assert.equal(host, "0.0.0.0");
    assert.equal(
      loadConfig({ STUDENT_ACCESS_CODE: "test", HOST: "127.0.0.1" }).host,
      "127.0.0.1",
    );
    const externalAddress = externalIPv4();

    const server = createLectureServer({ allowExternalHttp: true });
    server.listen(port, host);
    await once(server, "listening");
    t.after(() => {
      server.closeEventStreams();
      server.closeAllConnections();
      server.close();
    });
    const { localUrl, networkUrl, externalHeaders } = networkEndpoint(
      t,
      server,
      externalAddress,
    );

    assert.equal(
      (await fetch(`${networkUrl}/api/health`, { headers: externalHeaders }))
        .status,
      200,
    );
    const network = makeClient(t, networkUrl, {
      extraHeaders: externalHeaders,
    });
    const local = makeClient(t, localUrl);
    const connection = await network.post("student/connect", {
      seatNumber: 1,
      clientId: randomUUID(),
    });
    assert.equal(connection.status, 200);
    assert.equal(connection.data.seatId, "seat-1");
    await assert.rejects(
      makeClient(t, networkUrl, {
        extraHeaders: { ...externalHeaders, "X-Forwarded-Proto": "http" },
      }).dashboard(),
      /WebSocket 403/,
    );
    assert.equal(
      (
        await fetch(
          `${networkUrl}/api/dashboard/work-snapshots?seatId=seat-1&view=list`,
          { headers: externalHeaders },
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(
          `${localUrl}/api/dashboard/work-snapshots?seatId=seat-1&view=list`,
        )
      ).status,
      200,
    );
    const onlineStudent = {
      seatNumber: 10,
      attendanceMode: "online",
      clientId: randomUUID(),
    };
    assert.equal(
      (await network.post("student/connect", onlineStudent)).status,
      200,
    );
    assert.equal(
      (
        await network.post("student/screen-share/start", {
          seatId: "online-10",
          clientId: onlineStudent.clientId,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await local.post("dashboard/screen-share/request", {
          seatId: "online-10",
        })
      ).status,
      409,
    );
  },
);

test("external plain HTTP is rejected by default", async (t) => {
  const externalAddress = externalIPv4();
  const server = createLectureServer();
  server.listen(0, "0.0.0.0");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { localUrl, networkUrl, externalHeaders } = networkEndpoint(
    t,
    server,
    externalAddress,
  );
  const denied = await fetch(`${networkUrl}/api/health`, {
    headers: externalHeaders,
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error, "External HTTPS required");
  assert.equal((await fetch(`${localUrl}/api/health`)).status, 200);
});
