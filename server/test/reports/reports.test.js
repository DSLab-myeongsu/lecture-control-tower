import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createLectureServer } from "../../test-support/studentAuth.js";
import { tunnelRequest } from "../../test-support/tunnelRequest.js";

const PATH = "/api/dashboard/reports";

const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};

async function startService(t, reportPort) {
  process.env.REPORT_SCREEN_PORT = reportPort;
  const server = createLectureServer({ dashboardAccessCode: "ta-only" });
  delete process.env.REPORT_SCREEN_PORT;
  const base = `http://127.0.0.1:${await listen(server)}`;
  t.after(async () => {
    server.closeEventStreams();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return base;
}

async function setup(t, answer) {
  const seen = [];
  const feature = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const { method, url, headers } = request;
    seen.push({ method, url, headers, body: Buffer.concat(chunks).toString() });
    answer(request, response);
  });
  const reportPort = await listen(feature);
  const stopFeature = async () => {
    if (!feature.listening) return;
    feature.closeAllConnections();
    await new Promise((resolve) => feature.close(resolve));
  };
  t.after(stopFeature);
  const base = await startService(t, reportPort);
  return { base, seen, stopFeature, reportPort };
}

test("report requests are forwarded without dashboard cookies", async (t) => {
  const { base, seen, reportPort } = await setup(t, (_request, response) => {
    response.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Disposition": "attachment; filename*=UTF-8''a.pdf",
      "X-Internal": "hidden",
    });
    response.end("%PDF");
  });
  const pdf = await fetch(`${base}${PATH}/report.pdf?group=a%7Cb`, {
    headers: { Cookie: "secret=1" },
  });
  assert.equal(await pdf.text(), "%PDF");
  assert.equal(pdf.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.match(pdf.headers.get("content-disposition"), /a\.pdf/);
  assert.equal(pdf.headers.get("x-internal"), null);
  assert.equal(seen[0].url, "/report.pdf?group=a%7Cb");
  assert.equal(seen[0].headers.host, `127.0.0.1:${reportPort}`);
  assert.equal(seen[0].headers.cookie, undefined);

  await fetch(`${base}${PATH}/approve`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: '{"group":"g"}',
  });
  assert.equal(seen[1].body, '{"group":"g"}');
  assert.equal(seen[1].headers.origin, undefined);
  const deleted = await fetch(`${base}${PATH}/list`, { method: "DELETE" });
  assert.equal(deleted.status, 405);
});

test("report requests require the dashboard access code", async (t) => {
  const { base, seen } = await setup(t, (_request, response) =>
    response.end("{}"),
  );
  for (const path of ["", "/list", "/report.pdf?group=a"]) {
    const response = await tunnelRequest(base + PATH + path, {
      headers: {
        Host: "classroom.trycloudflare.com",
        "X-Forwarded-Proto": "https",
      },
    });
    assert.equal(response.status, 401);
  }
  const crossSite = await fetch(`${base}${PATH}/approve`, {
    method: "POST",
    headers: { Origin: "https://untrusted.example" },
  });
  assert.equal(crossSite.status, 403);
  assert.equal(seen.length, 0);
});

test("a stopped or broken report feature leaves the service running", async (t) => {
  let body = JSON.stringify({ waiting: 2, costWarning: "" });
  const { base, stopFeature } = await setup(t, (_request, response) =>
    response.end(body),
  );
  const status = async () => (await fetch(base + PATH)).json();
  assert.deepEqual(await status(), {
    available: true,
    waiting: 2,
    costWarning: "",
  });
  body = "<p>오류</p>";
  assert.deepEqual(await status(), { available: false });

  await stopFeature();
  assert.deepEqual(await status(), { available: false });
  const list = await fetch(`${base}${PATH}/list`);
  assert.equal(list.status, 503);
  assert.match((await list.json()).error, /리포트 기능에 연결할 수 없습니다/);
  const upload = await fetch(`${base}${PATH}/lecture/upload`, {
    method: "POST",
    body: "x".repeat(2_000_000),
  });
  assert.equal(upload.status, 503);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});

test("an invalid report port does not stop the service from starting", async (t) => {
  const base = await startService(t, "not-a-port");
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});
