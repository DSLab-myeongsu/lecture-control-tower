import test from "node:test";
import assert from "node:assert/strict";
import { runAnalysisJob } from "../../src/features/studentWork/utils/analysisJobTransport.ts";

test("analysis start returns promptly and subsequent request retrieves the result", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1)
      return Response.json(
        { jobId: JSON.parse(options.body).jobId },
        { status: 202 },
      );
    return Response.json({ snapshotId: "snapshot", estimatedCause: "test" });
  };
  try {
    const { response, data } = await runAnalysisJob(
      { snapshotId: "snapshot" },
      new AbortController().signal,
    );
    assert.equal(response.status, 200);
    assert.equal(data.snapshotId, "snapshot");
    assert.equal(calls.length, 2);
    const jobId = JSON.parse(calls[0].options.body).jobId;
    assert.equal(
      calls[1].url,
      `/api/dashboard/error-analysis/job?jobId=${jobId}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("temporary JSON gateway error retries the same job and completed error is terminal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(Math, "random", () => 1);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ url, options });
    if (calls.length === 1)
      return Response.json(
        { error: "busy" },
        { status: 429, headers: { "Retry-After": "3" } },
      );
    if (calls.length === 2) return Response.json({}, { status: 202 });
    if (calls.length === 3)
      return Response.json({ error: "gateway" }, { status: 503 });
    return Response.json(
      { error: "model failure" },
      {
        status: 502,
        headers: { "X-LCT-Analysis-State": "completed" },
      },
    );
  });
  const resultPromise = runAnalysisJob({}, new AbortController().signal);
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  await tick();
  t.mock.timers.tick(2999);
  await tick();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.body, calls[1].options.body);
  t.mock.timers.tick(1000);
  await tick();
  assert.equal(calls.length, 3);
  t.mock.timers.tick(2000);
  await tick();
  const result = await resultPromise;
  assert.equal(calls.length, 4);
  assert.equal(calls[2].url, calls[3].url);
  assert.equal(result.response.status, 502);
});

test("cancellation during retry cancels the same server job", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push({ url, options });
    return Response.json({}, { status: 503 });
  });
  const controller = new AbortController();
  const result = runAnalysisJob({}, controller.signal);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(requests.length, 2);
  assert.equal(
    JSON.parse(requests[0].options.body).jobId,
    JSON.parse(requests[1].options.body).jobId,
  );
});
