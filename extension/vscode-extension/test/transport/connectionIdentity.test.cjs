const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { parseConnectionIdentity } = require("../../src/network/connectionIdentity");

test("production new-window URI preserves the connection identity", () => {
  const identity = {
    serverUrl: "https://lecture.trycloudflare.com",
    clientId: randomUUID(),
    runId: randomUUID(),
    seatId: "seat-1",
    ticket: "A".repeat(43),
  };
  const query = new URLSearchParams({ identity: JSON.stringify(identity), windowId: "_blank" });
  // VS Code removes the window routing parameter before delivering the URI.
  query.delete("windowId");
  assert.deepEqual(parseConnectionIdentity(query.toString(), false), identity);
  assert.deepEqual(parseConnectionIdentity(decodeURIComponent(query.toString()), false), identity);
  assert.deepEqual(parseConnectionIdentity(JSON.stringify(identity), false), identity);
  assert.throws(() => parseConnectionIdentity(query.toString(), true));
});
