const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");

test("local screen bridge preserves a share during transient recovery but never auto-registers an ended share", async (t) => {
  const filename = join(__dirname, "../../src/screenShare/screenShare.js");
  let bridgeUrl;
  const module = { exports: {} };
  runInNewContext(readFileSync(filename, "utf8"), {
    module,
    __dirname: join(__dirname, "../../src/screenShare"),
    require(name) {
      if (name === "./capture/powerShellIntegration")
        return require("../../src/capture/powerShellIntegration");
      if (name === "vscode")
        return {
          env: {
            openExternal: async (url) => {
              bridgeUrl = url;
              return true;
            },
          },
          Uri: { parse: (url) => url },
        };
      return require(name);
    },
    URL,
    Buffer,
    AbortController,
    setInterval,
    clearInterval,
  });
  const session = { serverUrl: "https://example.test", ready: true };
  const remoteRequests = [];
  let shareEnded = false;
  const share = await module.exports.openScreenShare(
    session,
    async (_session, action) => {
      remoteRequests.push(action);
      if (action === "screen-share/start")
        return { shareId: "share-1", iceServers: [{ urls: "stun:test" }] };
      if (action === "screen-share/signal" && shareEnded)
        throw Object.assign(Error("Share ended"), { status: 409 });
      return { viewers: [] };
    },
  );
  session.screenShare = share;
  t.after(() => share.close());
  const request = (action) =>
    fetch(bridgeUrl + "/" + action, {
      method: "POST",
      body: "{}",
    });
  assert.equal((await request("start")).status, 200);
  assert.equal(share.shareId, "share-1");
  session.ready = false;
  assert.equal((await request("signal")).status, 503);
  assert.deepEqual(remoteRequests, ["screen-share/start"]);
  session.ready = true;
  assert.equal((await request("signal")).status, 200);
  shareEnded = true;
  assert.equal((await request("signal")).status, 409);
  assert.equal(
    remoteRequests.filter((action) => action === "screen-share/start").length,
    1,
  );
});

test("Chrome editor preserves sharing during transient heartbeat failure and closes it on revocation", async () => {
  const filename = join(__dirname, "../../src/extension.js");
  let closeCount = 0;
  const session = {
    ready: true,
    serverUrl: "https://example.test",
    seatId: "online-1",
    runId: "run-1",
    sessionToken: "a".repeat(43),
    screenShare: {
      async close() {
        closeCount++;
      },
    },
  };
  let error = Object.assign(Error("network interrupted"), {
    code: "ECONNRESET",
  });
  const module = { exports: {} };
  runInNewContext(
    readFileSync(filename, "utf8") +
      `
      activeSession = testSession;
      sendRequest = async () => { throw getError(); };
      module.exports.heartbeat = heartbeat;
      module.exports.currentSession = () => activeSession;
    `,
    {
      module,
      testSession: session,
      getError: () => error,
      URL,
      Buffer,
      AbortController,
      setTimeout,
      clearTimeout,
      require(name) {
        if (name === "./capture/powerShellIntegration")
          return require("../../src/capture/powerShellIntegration");
        if (name === "vscode")
          return { workspace: { isTrusted: false }, window: {} };
        if (name === "ws") return undefined;
        if (name.startsWith("./network/") || name.startsWith("./logging/"))
          return require("../../src/" + name.slice(2));
        return require(name);
      },
    },
  );
  await module.exports.heartbeat(session);
  assert.equal(closeCount, 0);
  assert.equal(module.exports.currentSession(), session);
  error = Object.assign(Error("editor revoked"), {
    status: 403,
    code: "SESSION_REVOKED",
  });
  await module.exports.heartbeat(session);
  await new Promise(setImmediate);
  assert.equal(closeCount, 1);
  assert.equal(module.exports.currentSession(), null);
  assert.equal(session.sessionToken, null);
});
