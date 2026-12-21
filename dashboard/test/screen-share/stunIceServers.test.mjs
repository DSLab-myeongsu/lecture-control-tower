import { test } from "node:test";
import assert from "node:assert/strict";
import { stunIceServers } from "../../src/features/seating/utils/stunIceServers.ts";

test("only server-supplied STUN addresses reach the peer connection", () => {
  assert.deepEqual(
    stunIceServers([
      { urls: "stun:public.example:3478" },
      {
        urls: ["turn:relay.example:3478", "stuns:public.example:5349"],
        username: "legacy-user",
        credential: "legacy-password",
      },
    ]),
    [{ urls: ["stun:public.example:3478", "stuns:public.example:5349"] }],
  );
});

test("missing STUN configuration cannot silently use a different server", () => {
  for (const servers of [
    undefined,
    [],
    [{ urls: "turn:relay.example:3478" }],
  ]) {
    assert.throws(() => stunIceServers(servers), /STUN/);
  }
});
