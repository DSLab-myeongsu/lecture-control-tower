const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const {
  parseConnectionIdentity,
} = require("../../src/network/connectionIdentity");

test("window-neutral URI preserves the connection identity", () => {
  const identity = {
    serverUrl: "https://dslab-teaching-assistant.com",
    clientId: randomUUID(),
    runId: randomUUID(),
    seatId: "seat-1",
    ticket: "A".repeat(43),
  };
  const query = new URLSearchParams({ identity: JSON.stringify(identity) });
  assert.deepEqual(parseConnectionIdentity(query.toString()), identity);
  assert.deepEqual(
    parseConnectionIdentity(decodeURIComponent(query.toString())),
    identity,
  );
  assert.deepEqual(parseConnectionIdentity(JSON.stringify(identity)), identity);
  assert.deepEqual(parseConnectionIdentity(query.toString()), identity);
  const localIdentity = { ...identity, serverUrl: "http://127.0.0.1:3000" };
  assert.deepEqual(
    parseConnectionIdentity(JSON.stringify(localIdentity)),
    localIdentity,
  );
});
