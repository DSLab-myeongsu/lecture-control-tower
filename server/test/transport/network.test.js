import { makeClient } from "../../test-support/httpClient.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import { randomUUID } from "node:crypto";
import { loadConfig } from "../../src/config.js";
import { createLectureServer, fetch } from "../../test-support/studentAuth.js";

function externalIPv4(t) {
  try {
    return Object.values(networkInterfaces())
      .flat()
      .find((address) => address.family === "IPv4" && !address.internal);
  } catch (error) {
    if (error.code !== "ERR_SYSTEM_ERROR") throw error;
    t.diagnostic(
      "Network interface enumeration is unavailable in this environment",
    );
    return undefined;
  }
}

test(
  "student endpoints accept non-loopback connections while the dashboard stays local",
  { timeout: 10000 },
  async (t) => {
    const { host, port } = loadConfig({
      STUDENT_ACCESS_CODE: "test",
      PORT: "0",
    });
    assert.equal(host, "0.0.0.0");
    assert.equal(
      loadConfig({ STUDENT_ACCESS_CODE: "test", HOST: "127.0.0.1" }).host,
      "127.0.0.1",
    );
    const externalAddress = externalIPv4(t);
    if (!externalAddress) return t.skip("No non-loopback IPv4 interface");

    const server = createLectureServer({ allowExternalHttp: true });
    server.listen(port, host);
    await once(server, "listening");
    t.after(() => {
      server.closeEventStreams();
      server.closeAllConnections();
      server.close();
    });
    const localUrl = `http://127.0.0.1:${server.address().port}`;
    const networkUrl = `http://${externalAddress.address}:${server.address().port}`;

    assert.equal((await fetch(`${networkUrl}/api/health`)).status, 200);
    const network = makeClient(t, networkUrl);
    const local = makeClient(t, localUrl);
    const connection = await network.post("student/connect", {
      seatNumber: 1,
      clientId: randomUUID(),
    });
    assert.equal(connection.status, 200);
    assert.equal(connection.data.seatId, "seat-1");
    await assert.rejects(network.dashboard());
    assert.equal(
      (
        await fetch(
          `${networkUrl}/api/dashboard/work-snapshots?seatId=seat-1&view=list`,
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
  const externalAddress = externalIPv4(t);
  if (!externalAddress) return t.skip("No non-loopback IPv4 interface");
  const server = createLectureServer();
  server.listen(0, "0.0.0.0");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  assert.equal(
    (
      await fetch(
        `http://${externalAddress.address}:${server.address().port}/api/health`,
      )
    ).status,
    403,
  );
  assert.equal(
    (await fetch(`http://127.0.0.1:${server.address().port}/api/health`))
      .status,
    200,
  );
});
