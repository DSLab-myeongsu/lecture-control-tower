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

test("extension keeps an active share only when the server confirms the original scope and share ID", async () => {
  const filename = join(__dirname, "../../src/extension.js");
  const session = {
    ready: false,
    serverUrl: "https://example.test",
    seatId: "online-1",
    runId: "run-1",
    lectureId: "lecture",
    layoutGeneration: "layout",
    sessionToken: "a".repeat(43),
  };
  let closeCount = 0;
  const newShare = () => ({
    shareId: "share-1",
    async close() {
      closeCount++;
      session.screenShare = null;
    },
  });
  session.screenShare = newShare();
  let nextResponse = {
    seatId: session.seatId,
    runId: session.runId,
    lectureId: session.lectureId,
    layoutGeneration: session.layoutGeneration,
    sessionToken: session.sessionToken,
    screenShareId: "share-1",
  };
  const module = { exports: {} };
  runInNewContext(
    readFileSync(filename, "utf8") +
      `
    activeSession = testSession;
    sendRequest = async () => getResponse();
    module.exports.register = register;
  `,
    {
      module,
      testSession: session,
      getResponse: () => nextResponse,
      URL,
      Buffer,
      AbortController,
      setTimeout,
      clearTimeout,
      require(name) {
        if (name === "vscode") return {};
        if (name.startsWith("./network/"))
          return require("../../src/" + name.slice(2));
        return require(name);
      },
    },
  );
  await module.exports.register(session);
  assert.equal(closeCount, 0);
  nextResponse = { ...nextResponse, screenShareId: null };
  await module.exports.register(session);
  assert.equal(closeCount, 1);
  session.screenShare = newShare();
  nextResponse = {
    ...nextResponse,
    screenShareId: "share-1",
    sessionToken: "b".repeat(43),
  };
  await module.exports.register(session);
  assert.equal(closeCount, 2);
});
