const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { createContext, runInContext } = require("node:vm");

test("screen-share browser accepts only server-supplied STUN addresses", () => {
  const html = readFileSync(
    join(__dirname, "../../src/screenShare/screenShare.html"),
    "utf8",
  );
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = new Map();
  const context = createContext({
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, {});
        return elements.get(id);
      },
    },
    window: { addEventListener() {} },
  });
  runInContext(script, context);
  assert.equal(runInContext("JSON.stringify(iceServers)", context), "[]");
  assert.throws(() => runInContext("updateIceServers([])", context), /STUN/);
  assert.throws(
    () =>
      runInContext(
        'updateIceServers([{urls:"turn:relay.example:3478"}])',
        context,
      ),
    /STUN/,
  );
  runInContext(
    'updateIceServers([{urls:["stun:public.example:3478","turn:relay.example:3478"],credential:"legacy"}])',
    context,
  );
  assert.deepEqual(
    JSON.parse(runInContext("JSON.stringify(iceServers)", context)),
    [{ urls: ["stun:public.example:3478"] }],
  );
  runInContext(
    'updateIceServers([{urls:"stun:recovered.example:3478"}])',
    context,
  );
  assert.deepEqual(
    JSON.parse(runInContext("JSON.stringify(iceServers)", context)),
    [{ urls: ["stun:recovered.example:3478"] }],
  );
});
