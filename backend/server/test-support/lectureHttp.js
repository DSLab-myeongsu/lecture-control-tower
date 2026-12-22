import { once } from "node:events";
import { makeClient } from "./httpClient.js";
import { createLectureServer, fetch } from "./studentAuth.js";

// 실제 HTTP/WebSocket 요청을 사용하고 테스트마다 서버를 종료한다.
export async function startLectureHttpTest(t, options = {}) {
  const server = createLectureServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeEventStreams();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const client = makeClient(t, base.replace(/\/api$/, ""));
  return {
    post: client.post,
    dashboard: client.dashboard,
    async get(path) {
      return (await fetch(`${base}/${path}`)).json();
    },
    async read(path, headers = {}) {
      const response = await fetch(`${base}/${path}`, { headers });
      const data = await response.json();
      return { status: response.status, data, body: data };
    },
  };
}
