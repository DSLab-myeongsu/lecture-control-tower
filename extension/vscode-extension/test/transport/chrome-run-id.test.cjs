const test = require("node:test");
const assert = require("node:assert/strict");
const { isChromeRunId } = require("../../src/network/chromeRunId");

test("accepts server-generated run IDs and rejects malformed IDs", () => {
  const uuid = "cea449fd-75f5-42c4-aaaa-123456789abc";
  assert.equal(isChromeRunId(`2026-12-22T07-01-57-252Z_${uuid}`), true);
  assert.equal(isChromeRunId(uuid), true);
  assert.equal(isChromeRunId(`../${uuid}`), false);
  assert.equal(isChromeRunId(null), false);
});
