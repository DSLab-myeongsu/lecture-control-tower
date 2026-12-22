import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import {
  createLectureServer,
  TEST_ACCESS_CODE,
} from "../../test-support/studentAuth.js";
import { tunnelRequest } from "../../test-support/tunnelRequest.js";
import { makeClient } from "../../test-support/httpClient.js";

async function setup(t) {
  const folder = await mkdtemp(join(tmpdir(), "lct-unified-"));
  const server = createLectureServer({
    dashboardAccessCode: "ta-only",
    surveyEnabled: true,
    lectureName: "AI Agent",
    surveyDatabase: join(folder, "responses.sqlite3"),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeEventStreams();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(folder, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const proxy = {
    Host: "classroom.trycloudflare.com",
    "X-Forwarded-Proto": "https",
  };
  const origin = "https://" + proxy.Host;
  return {
    server,
    base,
    proxy,
    origin,
    request: (path, options = {}) =>
      tunnelRequest(base + path, {
        ...options,
        headers: { ...proxy, ...options.headers },
      }),
  };
}

test("one origin provides public course routes, protected survey administration and persisted CSV", async (t) => {
  const { server, request, origin } = await setup(t);
  assert.equal(server.studentTunnelServer, undefined);
  assert.equal(server.dashboardTunnelServer, undefined);
  assert.equal(server.studentTlsServer, undefined);
  assert.equal((await request("/api/health")).status, 200);
  for (const slug of ["data-intelligence", "ai-agents", "chatgpt"]) {
    const page = await request(`/surveys/${slug}/survey?seat=12`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, new RegExp(`action="/surveys/${slug}/survey"`));
    assert.match(html, /name="seat"[^>]+value="12"/);
    assert.equal((await request(`/surveys/${slug}/styles.css`)).status, 200);
  }
  assert.equal((await request("/surveys/unknown/survey")).status, 404);
  assert.equal((await request("/survey-admin/admin")).status, 401);
  assert.equal((await request("/api/dashboard/logs")).status, 401);
  assert.equal((await request("/dashboard/")).status, 200);
  const login = (code) =>
    request("/dashboard-login", {
      method: "POST",
      headers: { Origin: origin },
      body: new URLSearchParams({ accessCode: code }),
    });
  assert.equal((await login(TEST_ACCESS_CODE)).status, 401);
  const auth = await login("ta-only");
  assert.equal(auth.status, 303);
  const Cookie = auth.headers.get("set-cookie").split(";")[0];
  const admin = (path, options = {}) =>
    request(path, { ...options, headers: { Cookie, ...options.headers } });
  const form = await (
    await request("/surveys/data-intelligence/survey?seat=12")
  ).text();
  const id = /name="submission_id" value="([^"]+)"/.exec(form)[1];
  const round = /name="survey_round" value="([^"]+)"/.exec(form)[1];
  const fields = new URLSearchParams({
    submission_id: id,
    survey_round: round,
    seat: "12",
    experience: "0",
    skills: "0",
    interest: "0",
  });
  for (const name of [...form.matchAll(/type="radio" name="([^"]+)"/g)].map(
    (match) => match[1],
  ))
    fields.set(name, "0");
  const submission = await request("/surveys/data-intelligence/survey", {
    method: "POST",
    body: fields,
    headers: { Origin: origin },
  });
  assert.equal(submission.status, 303);
  assert.equal(
    submission.headers.get("location"),
    "/surveys/data-intelligence/thanks",
  );
  assert.equal((await request(submission.headers.get("location"))).status, 200);
  const dashboard = await admin("/survey-admin/admin/data-intelligence");
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.match(
    await dashboard.text(),
    /\/survey-admin\/admin\/data-intelligence\/csv/,
  );
  const csv = await admin("/survey-admin/admin/data-intelligence/csv");
  assert.equal(csv.status, 200);
  assert.match(await csv.text(), /12/);
  assert.equal(
    (
      await admin("/survey-admin/admin/data-intelligence/reset", {
        method: "POST",
        headers: { Origin: "https://untrusted.example" },
        body: new URLSearchParams({ reset_version: "1" }),
      })
    ).status,
    403,
  );
});

async function rpc(socket, action, session, body = {}) {
  const requestId = randomUUID();
  const result = new Promise((resolve) => {
    const receive = (bytes) => {
      const message = JSON.parse(bytes);
      if (message.event === "rpc:result" && message.requestId === requestId) {
        socket.off("message", receive);
        resolve(message);
      }
    };
    socket.on("message", receive);
  });
  socket.send(
    JSON.stringify({
      event: "rpc",
      action,
      requestId,
      packet: {
        id: requestId,
        clientId: session.clientId,
        runId: session.runId,
        body: { seatId: session.seatId, clientId: session.clientId, ...body },
      },
    }),
  );
  return result;
}
test(
  "Chrome realtime RPC authorize independently of dashboard routes",
  { timeout: 10000 },
  async (t) => {
    const { base, proxy } = await setup(t);
    const client = makeClient(t, base, { extraHeaders: proxy });
    const unsupported = await client.post("student/connect", {
      clientId: randomUUID(),
      seatNumber: 1,
      floating: true,
    });
    assert.equal(unsupported.status, 400);
    const chromeClientId = randomUUID();
    const chrome = await client.post("student/connect", {
      clientId: chromeClientId,
      seatNumber: 3,
      attendanceMode: "online",
      chromeOwner: true,
    });
    assert.equal(chrome.status, 200);
    assert.equal(chrome.data.surveyPath, "/surveys/ai-agents/survey");
    const browser = { ...chrome.data, clientId: chromeClientId };
    const chromeSocket = new WebSocket(
      base.replace("http:", "ws:") + "/api/student/companion-socket",
      [
        "lct-session",
        browser.seatId,
        browser.clientId,
        browser.runId,
        browser.sessionToken,
      ],
      { headers: { ...proxy, Origin: "chrome-extension://" + "a".repeat(32) } },
    );
    t.after(() => chromeSocket.terminate());
    await once(chromeSocket, "open");
    assert.equal(
      (await rpc(chromeSocket, "chrome/state", browser)).status,
      200,
    );
    assert.equal(
      (
        await rpc(chromeSocket, "questions/send", browser, {
          text: "test",
          requestId: randomUUID(),
        })
      ).status,
      200,
    );
    assert.equal(
      (await rpc(chromeSocket, "chrome/screen-share/request", browser)).status,
      200,
    );
    assert.equal(
      (await rpc(chromeSocket, "chrome/state", browser)).data
        .screenShareRequestState,
      "student_pending",
    );
    assert.equal(
      (await rpc(chromeSocket, "floating/state", browser)).status,
      400,
    );
  },
);
