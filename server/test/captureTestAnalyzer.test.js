import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createCaptureTestAnalyzer } from "../src/services/captureTestAnalyzer.js";
import { distinctModelFamilies } from "../src/services/errorAnalysis.js";
import { createLectureServer } from "../test-support/studentAuth.js";

function testFile(t) {
  const root = mkdtempSync(join(tmpdir(), "lct-openrouter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, ".env.capture-test");
}

test("test server refreshes the key without exposing it or restarting sessions", async (t) => {
  const file = testFile(t);
  const server = createLectureServer({
    errorAnalyzer: createCaptureTestAnalyzer(file),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const url =
    "http://127.0.0.1:" +
    server.address().port +
    "/api/dashboard/work-snapshots?view=list&seatId=seat-1";
  const first = await fetch(url);
  assert.equal((await first.json()).aiConfigured, false);
  writeFileSync(file, "\uFEFFOPENROUTER_API_KEY=mock-key-for-local-server\r\n");
  const after = await fetch(url, {
    headers: { "If-None-Match": first.headers.get("etag") },
  });
  assert.equal(after.status, 200);
  const data = await after.json();
  assert.equal(data.aiConfigured, true);
  assert.ok(!JSON.stringify(data).includes("mock-key-for-local-server"));
  rmSync(file);
  assert.equal((await (await fetch(url)).json()).aiConfigured, false);
});

test("capture test pins the requested model, keeps approvals and replaces the analyzer on key rotation", (t) => {
  const file = testFile(t);
  const initial = "OPENROUTER_API_KEY=mock-first\nOPENROUTER_MODEL=ignore-me\n";
  writeFileSync(file, initial);
  let instances = 0;
  const analyzer = createCaptureTestAnalyzer(file, (options) => {
    instances++;
    return {
      configured: !!options.apiKey,
      analyze: () => options,
      cancelApproval: () => instances,
    };
  });
  assert.equal(readFileSync(file, "utf8"), initial);
  const { model, verificationModel } = analyzer.analyze();
  assert.equal(model, "openai/gpt-4o-mini");
  assert.equal(verificationModel, "openai/gpt-5-mini");
  assert.ok(distinctModelFamilies(model, verificationModel));
  assert.equal(analyzer.cancelApproval(), 1);
  writeFileSync(file, "OPENROUTER_API_KEY=mock-second");
  assert.equal(analyzer.analyze().apiKey, "mock-second");
  assert.equal(instances, 2);
  writeFileSync(file, "OPENROUTER_API_KEY=");
  assert.equal(analyzer.configured, false);
});
