import { makeClient } from "../../test-support/httpClient.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createTlsFixture } from "../../test-support/tlsFixture.js";
import { request as httpsRequest } from "node:https";
import { createLectureServer } from "../../test-support/studentAuth.js";
import { loadConfig } from "../../src/config.js";

test(
  "TLS student listener shares sessions with the local dashboard and rejects dashboard access",
  { timeout: 15000 },
  async (t) => {
    // 이전 배포의 환경 변수가 남아 있어도 중계 설정을 제공하지 않는다.
    const legacyTurn = {
      TURN_URL: "turn:relay.invalid:3478",
      TURN_USERNAME: "legacy-user",
      TURN_CREDENTIAL: "legacy-password",
    };
    const previousEnvironment = Object.fromEntries(
      Object.keys(legacyTurn).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, legacyTurn);
    t.after(() => {
      for (const [key, value] of Object.entries(previousEnvironment)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const { keyFile, certFile, cert } = createTlsFixture(t);
    const { tlsOptions } = loadConfig({
      STUDENT_ACCESS_CODE: "test",
      TLS_CERT_FILE: certFile,
      TLS_KEY_FILE: keyFile,
    });
    const server = createLectureServer({ tlsOptions });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeEventStreams();
      server.closeAllConnections();
      server.close();
    });
    const tlsUrl = `https://127.0.0.1:${server.address().port}`;
    const localUrl = tlsUrl;
    const ca = cert;
    // 검증을 끄지 않고 임시 인증서를 신뢰하는 HTTPS 클라이언트로 실제 전송을 검증한다.
    function studentRequest(path, body) {
      return new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const request = httpsRequest(
          `${tlsUrl}/api/${path}`,
          {
            ca,
            servername: "localhost",
            method: payload ? "POST" : "GET",
            headers: payload
              ? {
                  Host: "remote.example",
                  "Content-Type": "application/json",
                  "Content-Length": Buffer.byteLength(payload),
                }
              : { Host: "remote.example" },
          },
          (response) => {
            let text = "";
            response.on("data", (chunk) => (text += chunk));
            response.on("end", () =>
              resolve({ status: response.statusCode, data: JSON.parse(text) }),
            );
          },
        );
        request.on("error", reject);
        request.end(payload);
      });
    }
    const external = makeClient(t, tlsUrl, {
      ca,
      rejectUnauthorized: true,
      extraHeaders: { Host: "remote.example" },
    });
    const local = makeClient(t, localUrl, { ca, rejectUnauthorized: true });
    const student = { seatId: "online-10", clientId: randomUUID() };
    assert.equal((await studentRequest("health")).status, 200);
    assert.equal(
      (await studentRequest("dashboard/screen-share?seatId=online-10")).status,
      403,
    );
    await assert.rejects(external.dashboard());
    assert.equal(
      (
        await external.post("student/connect", {
          seatNumber: 10,
          attendanceMode: "online",
          clientId: student.clientId,
        })
      ).status,
      200,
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
    const started = await external.post("student/screen-share/start", student);
    assert.equal(started.status, 200);
    const expectedIceServers = [{ urls: "stun:stun.l.google.com:19302" }];
    assert.deepEqual(started.data.iceServers, expectedIceServers);
    const shareId = started.data.shareId;
    const signaling = await local.post("dashboard/screen-share/signal", {
      seatId: student.seatId,
    });
    assert.equal(signaling.status, 200);
    assert.equal(signaling.data.shareId, shareId);
    assert.deepEqual(signaling.data.iceServers, expectedIceServers);
    viewer.emit("screen:subscribe", student.seatId);
    await local.post("dashboard/ping", { seatId: student.seatId });
    const frame = Buffer.alloc(825000, 1);
    frame[0] = 255;
    frame[1] = 216;
    frame[frame.length - 2] = 255;
    frame[frame.length - 1] = 217;
    const oversizedFrame = Buffer.alloc(900001);
    oversizedFrame[0] = 255;
    oversizedFrame[1] = 216;
    oversizedFrame[oversizedFrame.length - 2] = 255;
    oversizedFrame[oversizedFrame.length - 1] = 217;
    assert.equal(
      (
        await external.post("student/screen-share/frame", {
          ...student,
          shareId,
          frame: oversizedFrame,
        })
      ).status,
      400,
    );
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
    const ended = once(viewer, "screen:ended");
    assert.equal(
      (
        await external.post("student/screen-share/stop", {
          ...student,
          shareId,
        })
      ).status,
      200,
    );
    assert.equal((await ended)[0].seatId, student.seatId);
  },
);

test("TLS configuration requires both certificate and key", () => {
  assert.throws(
    () =>
      loadConfig({
        STUDENT_ACCESS_CODE: "test",
        TLS_CERT_FILE: "certificate.pem",
      }),
    /both/,
  );
  const { port } = loadConfig({ STUDENT_ACCESS_CODE: "test", PORT: "3000" });
  assert.equal(port, 3000);
});
