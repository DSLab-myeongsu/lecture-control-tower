import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSurveyHandler } from "../../src/http/survey.js";

test("survey handler preserves routing and Node.js survey responses", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lct-survey-"));
  const handler = createSurveyHandler({
    database: join(directory, "survey.jsonl"),
  });
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, "http://localhost").pathname;
    void handler(request, response, pathname, false);
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const surveyUrl = `${baseUrl}/surveys/data-intelligence/survey?seat=12`;
    const response = await fetch(surveyUrl);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /name="seat"[^>]*value="12"/);
    const head = await fetch(surveyUrl, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal(
      (await fetch(`${baseUrl}/surveys/unknown/survey`)).status,
      404,
    );
    assert.equal((await fetch(surveyUrl, { method: "PUT" })).status, 405);
    handler.close();
    assert.equal((await fetch(surveyUrl)).status, 503);
  } finally {
    handler.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
