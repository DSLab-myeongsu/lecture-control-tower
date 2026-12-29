import test from "node:test";
import assert from "node:assert/strict";
import { SERVER_URL, authorizeStudentServer } from "../../src/server-config.js";

test("source fallback is production and permissions target only the configured origin", async () => {
  assert.equal(SERVER_URL, "https://dslab-teaching-assistant.com");
  for (const [serverUrl, origin] of [
    [SERVER_URL, "https://dslab-teaching-assistant.com/*"],
    ["http://127.0.0.1:3000", "http://127.0.0.1/*"],
  ]) {
    await authorizeStudentServer(
      {
        request: async (permission) => {
          assert.deepEqual(permission, { origins: [origin] });
          return true;
        },
      },
      serverUrl,
    );
    await assert.rejects(
      authorizeStudentServer({ request: async () => false }, serverUrl),
      /권한/,
    );
  }
});
