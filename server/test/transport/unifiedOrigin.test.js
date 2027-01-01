import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { createSeatLayoutStore } from "../../src/repositories/seatLayout.js";
import {
  createLectureServer,
  TEST_ACCESS_CODE,
} from "../../test-support/studentAuth.js";
import { tunnelRequest } from "../../test-support/tunnelRequest.js";
import { makeClient } from "../../test-support/httpClient.js";

async function setup(t, lectureName = "AI Agent") {
  const folder = await mkdtemp(join(tmpdir(), "lct-unified-"));
  const server = createLectureServer({
    dashboardAccessCode: "ta-only",
    instructorAccessCode: "instructor-only",
    surveyEnabled: true,
    lectureName,
    surveyDatabase: join(folder, "responses.jsonl"),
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
    Host: "dslab-teaching-assistant.com",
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

test("one origin provides public course routes, protected survey administration and authenticated current-run survey results", async (t) => {
  const { server, request, origin, base, proxy } = await setup(
    t,
    "데이터 인텔리전스",
  );
  const client = makeClient(t, base, { extraHeaders: proxy });
  for (const attendanceMode of ["onsite", "online"]) {
    const registration = await client.post("student/connect", {
      clientId: randomUUID(),
      seatNumber: 12,
      attendanceMode,
      chromeOwner: true,
    });
    assert.equal(registration.status, 200);
  }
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
    run_id: server.runId,
    seat: "12",
    seat_area: "onsite",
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
  // 강사 인증을 거친 읽기 전용 결과만 공개되며 학생 토큰이나 직접 접근으로는 조회할 수 없다.
  const resultsPath = "/api/instructor/survey-results?phase=survey";
  assert.equal((await request(resultsPath)).status, 401);
  const instructor = await request("/api/instructor/login", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "chrome-extension://" + "a".repeat(32),
    },
    body: JSON.stringify({ accessCode: "instructor-only" }),
  });
  assert.equal(instructor.status, 200);
  const { token } = await instructor.json();
  const authHeaders = {
    Authorization: "Bearer " + token,
    Origin: "chrome-extension://" + "a".repeat(32),
  };
  const results = await request(resultsPath, { headers: authHeaders });
  assert.equal(results.status, 200);
  const data = await results.json();
  assert.equal(data.selectedRunId, server.runId);
  assert.equal(data.count, 1);
  assert.equal(data.courseSlug, "data-intelligence");
  assert.deepEqual(
    data.courses.map(({ slug }) => slug),
    ["data-intelligence"],
  );
  // 이전 클라이언트가 다른 강의 ID를 전송해도 현재 강의의 결과만 반환한다.
  const otherCourse = await request(resultsPath + "&course=ai-agents", {
    headers: authHeaders,
  });
  assert.equal(otherCourse.status, 200);
  assert.equal((await otherCourse.json()).courseSlug, "data-intelligence");
  const evaluation = await request(
    "/api/instructor/survey-results?phase=evaluation",
    {
      headers: authHeaders,
    },
  );
  assert.equal(evaluation.status, 200);
  const evaluationData = await evaluation.json();
  assert.equal(evaluationData.courseSlug, "data-intelligence");
  assert.equal(evaluationData.evaluation, true);
  assert.equal(evaluationData.count, 0);

  assert.deepEqual(data.participation, {
    total: 72,
    participated: 1,
    rate: 1.4,
    unmatched: 0,
  });
  const signals = await request("/api/instructor/signals", {
    headers: authHeaders,
  });
  assert.equal((await signals.json()).surveyRevision, 2);
  assert.equal(
    data.questions.some((question) => question.key === "seat"),
    false,
  );
  assert.equal(JSON.stringify(data).includes(id), false);
  assert.equal(
    (await request(resultsPath, { method: "POST", headers: authHeaders }))
      .status,
    404,
  );
  assert.equal(
    (
      await request(resultsPath, {
        headers: { ...authHeaders, Origin: "https://untrusted.example" },
      })
    ).status,
    403,
  );
  const dashboard = await admin("/survey-admin/admin/data-intelligence");
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.headers.get("x-frame-options"), "SAMEORIGIN");
  const dashboardHtml = await dashboard.text();
  assert.match(dashboardHtml, /참여 1 \/ 전체 72좌석/);
  assert.doesNotMatch(dashboardHtml, /강사에게 보내기/);
  assert.equal(
    (
      await request(resultsPath + "&runId=previous-run", {
        headers: authHeaders,
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request("/api/instructor/survey-results/reports", {
        headers: authHeaders,
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await admin(
        `/survey-admin/admin/data-intelligence/send?runId=${server.runId}`,
        {
          method: "POST",
          headers: { Origin: origin },
          body: new URLSearchParams({ run_id: server.runId }),
        },
      )
    ).status,
    404,
  );

  // 강사의 실시간 소켓이 새 응답 제출을 즉시 알리는지 확인한다.
  const instructorSocket = new WebSocket(
    base.replace("http:", "ws:") + "/api/instructor/socket",
    ["lct-instructor", token],
    { headers: { ...proxy, Origin: authHeaders.Origin } },
  );
  t.after(() => instructorSocket.terminate());
  await once(instructorSocket, "open");
  const newForm = await (
    await request("/surveys/data-intelligence/survey?seat=13")
  ).text();
  fields.set(
    "submission_id",
    /name="submission_id" value="([^"]+)"/.exec(newForm)[1],
  );
  fields.set("seat", "13"); // 좌석 접속 없이 제출해도 전체 배치의 유효 좌석이면 참여로 집계한다.
  const waitForRevision = (revision) =>
    new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(Error("Survey revision not received")),
        5000,
      );
      const onMessage = (bytes) => {
        const snapshot = JSON.parse(bytes);
        if (snapshot.surveyRevision !== revision) return;
        clearTimeout(timeout);
        instructorSocket.off("message", onMessage);
        resolve(snapshot);
      };
      instructorSocket.on("message", onMessage);
    });
  const changed = waitForRevision(3);
  assert.equal(
    (
      await request("/surveys/data-intelligence/survey", {
        method: "POST",
        body: fields,
        headers: { Origin: origin },
      })
    ).status,
    303,
  );
  await changed;
  const updated = await (
    await request(resultsPath, { headers: authHeaders })
  ).json();
  assert.equal(updated.count, 2);
  assert.deepEqual(updated.participation, {
    total: 72,
    participated: 2,
    rate: 2.8,
    unmatched: 0,
  });
  const layout = createSeatLayoutStore(null).snapshot();
  const layoutChanged = waitForRevision(4);
  const localDashboard = makeClient(t, base);
  const layoutResult = await localDashboard.post("dashboard/seat-layout", {
    ...layout,
    runId: server.runId,
    seatPositions: layout.seatPositions.filter(({ id }) => id !== "seat-60"),
  });
  assert.equal(layoutResult.status, 200);
  await layoutChanged;
  const afterLayoutChange = await (
    await request(resultsPath, { headers: authHeaders })
  ).json();
  assert.deepEqual(afterLayoutChange.participation, {
    total: 71,
    participated: 2,
    rate: 2.8,
    unmatched: 0,
  });
  instructorSocket.close();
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

test("development server rejects public HTTP and WebSocket access even behind a persistent tunnel", async (t) => {
  const server = createLectureServer({
    dashboardAccessCode: "ta-only",
    instructorAccessCode: "instructor-only",
    developmentMode: true,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.close();
    server.closeAllConnections();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = {
    Host: "dslab-teaching-assistant.com",
    "X-Forwarded-Proto": "https",
  };
  assert.equal((await tunnelRequest(base + "/api/health")).status, 200);
  for (const [path, method] of [
    ["/api/health", "GET"],
    ["/api/dashboard/reports", "GET"],
    ["/api/student/disconnect", "POST"],
  ]) {
    const denied = await tunnelRequest(base + path, { headers, method });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, "LOCAL_DEVELOPMENT_ONLY");
  }
  const socketUrl = base.replace("http:", "ws:") + "/api/dashboard/socket";
  const localSocket = new WebSocket(socketUrl);
  t.after(() => localSocket.terminate());
  await once(localSocket, "open");

  const remoteSocket = new WebSocket(socketUrl, { headers });
  remoteSocket.on("error", () => {});
  t.after(() => remoteSocket.terminate());
  const [request, response] = await once(remoteSocket, "unexpected-response");
  assert.equal(response.statusCode, 403);
  response.resume();
  request.destroy();
});
