const vscode = require("vscode");
const { createServer } = require("node:http");
const { randomUUID } = require("node:crypto");

const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const page = readFileSync(join(__dirname, "screenShare.html"), "utf8");

async function openScreenShare(session, sendRequest, invite) {
  const target = new URL(session.serverUrl);
  if (
    target.protocol !== "https:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname)
  )
    throw new Error(
      `현재 연결은 암호화되지 않은 HTTP입니다. Chrome 확장 프로그램에서 현재 강의 서버에 다시 연결하세요.`,
    );
  if (vscode.env.remoteName)
    throw new Error("화면 공유는 로컬 VS Code에서 실행하세요.");
  const route = `/${randomUUID()}`;
  let shareId = null,
    closed = false,
    lastActivity = Date.now();
  let iceServers = [];
  let registration = null;
  // 공유 등록 및 종료가 겹치더라도 하나의 등록 작업만 유지한다.
  function registerShare(payload) {
    if (!registration) {
      registration = (async () => {
        const deadline = Date.now() + 25_000;
        const result = await sendRequest(
          session,
          "screen-share/start",
          { ...payload, trickle: true },
          { timeoutMs: 8_000, remainingMs: () => deadline - Date.now() },
        );
        shareId = result.shareId;
        iceServers = result.iceServers ?? [];
        if (closed) {
          await sendRequest(session, "screen-share/stop", { shareId }).catch(
            () => {},
          );
          shareId = null;
        }
      })().finally(() => {
        registration = null;
      });
    }
    return registration;
  }
  const server = createServer(async (request, response) => {
    const reply = (code, body) => {
      if (response.destroyed || response.writableEnded) return;
      response.writeHead(code, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      response.end(JSON.stringify(body));
    };
    try {
      if (
        closed ||
        request.headers.host !== `127.0.0.1:${server.address()?.port}`
      )
        return reply(403, {});
      if (request.method === "GET" && request.url === route) {
        response.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; media-src blob:; frame-ancestors 'none'",
        });
        return response.end(page);
      }
      if (
        request.method !== "POST" ||
        !request.url.startsWith(route + "/") ||
        (request.headers.origin &&
          request.headers.origin !==
            `http://127.0.0.1:${server.address()?.port}`)
      )
        return reply(403, {});
      const action = request.url.slice(route.length + 1);
      if (!["start", "signal", "frame", "stop"].includes(action))
        return reply(404, {});
      const maxBodyBytes =
        action === "frame" ? 1210000 : action === "signal" ? 131072 : 8192;
      let size = 0;
      const chunks = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > maxBodyBytes) return reply(413, {});
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks);
      let body;
      try {
        body = JSON.parse(raw.toString() || "{}");
      } catch {
        return reply(400, {});
      }
      lastActivity = Date.now();
      if (action === "start") {
        if (shareId || registration) return reply(409, {});
        await registerShare({ invite });
        if (closed) return reply(409, {});
      } else if (action === "signal") {
        if (!shareId) return reply(409, {});
        const signalingShareId = shareId;
        const signalingController = new AbortController();
        response.once("close", () => {
          if (!response.writableEnded) signalingController.abort();
        });
        // 재연결 중에는 기존 P2P를 유지하되 새 시그널링은 보내지 않는다.
        if (!session.ready) return reply(503, {});
        return reply(
          200,
          await sendRequest(
            session,
            "screen-share/signal",
            {
              shareId: signalingShareId,
              answers: body.answers,
              candidateUpdates: body.candidateUpdates,
            },
            // 브라우저가 다음 조회를 담당하므로 내부 재시도를 중첩하지 않는다.
            {
              signal: signalingController.signal,
              maxAttempts: 1,
              timeoutMs: 7_000,
            },
          ),
        );
      } else if (action === "frame") {
        if (!shareId) return reply(409, {});
        if (!session.ready) return reply(503, {});
        return reply(
          200,
          await sendRequest(
            session,
            "screen-share/frame",
            { shareId, frame: body.frame },
            { maxAttempts: 1, timeoutMs: 7_000 },
          ),
        );
      } else {
        reply(200, { ok: true });
        await close();
        return;
      }
      reply(200, { ok: true, iceServers });
    } catch (error) {
      reply(
        [401, 403, 404, 409, 410].includes(error.status) ? error.status : 502,
        { error: error.status === 409 ? error.message : undefined },
      );
    }
  });
  let timer;
  async function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    server.close();
    server.closeAllConnections?.();
    if (registration) await registration.catch(() => {});
    if (shareId)
      await sendRequest(session, "screen-share/stop", { shareId }).catch(
        () => {},
      );
    if (session.screenShare?.close === close) session.screenShare = null;
  }
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  timer = setInterval(() => {
    if (Date.now() - lastActivity > (shareId ? 60000 : 300000)) void close();
  }, 1000);
  try {
    if (
      !(await vscode.env.openExternal(
        vscode.Uri.parse(`http://127.0.0.1:${server.address().port}${route}`),
      ))
    )
      throw Error("브라우저를 열 수 없습니다.");
  } catch (error) {
    await close();
    throw error;
  }
  return {
    close,
    get shareId() {
      return shareId;
    },
  };
}
module.exports = { openScreenShare };
