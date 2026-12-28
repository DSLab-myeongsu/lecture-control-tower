import { test } from "node:test";
import assert from "node:assert/strict";
import {
  fetchFullSource,
  SourceReadError,
} from "../../src/features/studentWork/utils/fullSource.ts";

const version = "a".repeat(64);
const scope = { seatId: "seat-1", sessionId: "session" };
const entry = { file: "main.py", snapshotId: "snapshot" };
test("full source combines every chunk in order and preserves split Unicode", async (t) => {
  const content = "가😀\n".repeat(35000);
  const chunks = [
    content.slice(0, 2),
    content.slice(2, 100000),
    content.slice(100000),
  ];
  let offset = 0;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    const query = new URL(url, "http://test").searchParams;
    assert.equal(query.get("offset"), String(offset));
    assert.equal(query.get("version"), calls ? version : null);
    const chunk = chunks[calls++];
    const nextOffset = calls === chunks.length ? null : offset + chunk.length;
    const data = {
      file: entry.file,
      format: "text",
      version,
      contentVersion: version,
      offset,
      nextOffset,
      content: chunk,
    };
    offset = nextOffset;
    return Response.json(data);
  });
  const result = await fetchFullSource(
    scope,
    entry,
    new AbortController().signal,
  );
  assert.equal(result.source.content, content);
  assert.equal(result.source.truncated, false);
  assert.equal(calls, 3);
});
test("full source rejects a changed version rather than mixing chunks", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      file: entry.file,
      format: "text",
      version: calls ? "b".repeat(64) : version,
      contentVersion: version,
      offset: calls,
      nextOffset: calls++ ? null : 1,
      content: "x",
    }),
  );
  await assert.rejects(
    fetchFullSource(scope, entry, new AbortController().signal),
    /변경/,
  );
});
test("closing a view cancels in-progress full source loading", async (t) => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    controller.abort();
    signal.throwIfAborted();
  });
  await assert.rejects(fetchFullSource(scope, entry, controller.signal));
});

test("malformed notebook refresh rejects instead of replacing existing notebook with text", async (t) => {
  for (const content of ['{"cells": [', '{"metadata":{}}']) {
    const notebookEntry = { file: "lab.ipynb", snapshotId: "snapshot" };
    t.mock.method(globalThis, "fetch", async () =>
      Response.json({
        file: notebookEntry.file,
        format: "text",
        version,
        contentVersion: version,
        offset: 0,
        nextOffset: null,
        content,
      }),
    );
    await assert.rejects(
      fetchFullSource(scope, notebookEntry, new AbortController().signal),
      /Notebook/,
    );
    t.mock.restoreAll();
  }
});

test("HTTP failures distinguish invalid requests from temporary unavailability", async (t) => {
  for (const status of [400, 404, 409, 429, 503]) {
    t.mock.method(
      globalThis,
      "fetch",
      async () => new Response(null, { status }),
    );
    await assert.rejects(
      fetchFullSource(scope, entry, new AbortController().signal),
      (error) =>
        error instanceof SourceReadError &&
        error.permanent === (status === 400),
    );
    t.mock.restoreAll();
  }
});
