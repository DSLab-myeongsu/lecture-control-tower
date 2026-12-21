import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config.js";

test("STUN addresses are configurable, deduplicated and restricted to STUN", () => {
  const env = { STUDENT_ACCESS_CODE: "test-code" };
  assert.deepEqual(loadConfig(env).stunUrls, ["stun:stun.l.google.com:19302"]);
  assert.deepEqual(
    loadConfig({
      ...env,
      STUN_URLS:
        "stun:stun.example.org:3478, stuns:stun.example.net:5349, stun:stun.example.org:3478",
    }).stunUrls,
    ["stun:stun.example.org:3478", "stuns:stun.example.net:5349"],
  );
  for (const invalid of [
    "turn:relay.example.org:3478",
    "stun:host:99999",
    "https://example.org",
    " , ",
  ])
    assert.throws(
      () => loadConfig({ ...env, STUN_URLS: invalid }),
      /STUN_URLS/,
    );
});
