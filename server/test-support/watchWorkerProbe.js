import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createLectureServer, TEST_ACCESS_CODE } from "./studentAuth.js";
import { post } from "../../extension/chrome-extension/src/protocol.js";
import { countInputTokens } from "../src/services/analysisBudget.js";
import { COURSES } from "../src/survey/questions.js";

const root = process.argv[2];
const server = createLectureServer({
  developmentMode: true,
  telemetryRoot: root,
  surveyEnabled: true,
  surveyDatabase: join(root, "survey.jsonl"),
});
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const serverUrl = `http://127.0.0.1:${server.address().port}`;
  const chrome = { serverUrl, clientId: randomUUID() };
  const chromeRequest = (url, options) =>
    fetch(url, {
      ...options,
      headers: {
        ...options.headers,
        Origin: "chrome-extension://" + "a".repeat(32),
      },
    });
  Object.assign(
    chrome,
    await post(
      chrome,
      "connect",
      {
        seatNumber: 1,
        attendanceMode: "onsite",
        chromeOwner: true,
      },
      randomUUID(),
      TEST_ACCESS_CODE,
      chromeRequest,
    ),
  );
  const { ticket } = await post(
    chrome,
    "chrome/editor-ticket",
    {
      workSharingAllowed: true,
      aiAnalysisAllowed: false,
    },
    randomUUID(),
    undefined,
    chromeRequest,
  );
  const hostId = randomUUID();
  const editorRequest = (session, action, body = {}) =>
    post(session, action, body, randomUUID(), undefined, (url, options) =>
      fetch(url, {
        ...options,
        headers: { ...options.headers, "X-LCT-Host-Id": hostId },
      }),
    );
  const paired = await editorRequest(
    { ...chrome, sessionToken: ticket },
    "editor/pair",
  );
  const editor = { ...chrome, sessionToken: paired.sessionToken };
  await editorRequest(editor, "heartbeat", { workSharingAllowed: true });

  // 사용자의 초기 빈 스냅샷, 이후 편집 정보 및 대용량 요청을 실제 HTTP로 검증한다.
  for (const [index, content] of [
    "",
    "print(42)",
    "print(42)\n".repeat(30000),
  ].entries()) {
    const snapshot = {
      dashboardVersion: 1,
      id: randomUUID(),
      capturedAt: new Date().toISOString(),
      trigger: index === 0 ? "connected" : "file_saved",
      projectFiles: content ? ["main.py"] : [],
      sources: content ? [{ file: "main.py", content, startLine: 1 }] : [],
    };
    const delivered = await editorRequest(editor, "work:sync", {
      aiAnalysisAllowed: false,
      workSnapshots: [snapshot],
    });
    assert.deepEqual(delivered.acknowledgedSnapshotIds, [snapshot.id]);
    const list = await fetch(
      serverUrl +
        "/api/dashboard/work-snapshots?" +
        new URLSearchParams({ seatId: chrome.seatId, view: "list" }),
    );
    assert.equal(list.status, 200);
    const data = await list.json();
    assert.equal(data.liveWorkspace.snapshotId, snapshot.id);
    const detail = await fetch(
      serverUrl +
        "/api/dashboard/work-snapshots?" +
        new URLSearchParams({
          seatId: chrome.seatId,
          sessionId: data.sessionId,
          view: "sync-detail",
          snapshotId: snapshot.id,
        }),
    );
    assert.equal(detail.status, 200);
    const saved = await detail.json();
    assert.equal(saved.id, snapshot.id);
    if (content) assert.ok(saved.sources[0].content.startsWith("print(42)"));
  }
  // 동일한 Worker 응답 방식에 의존하는 설문 및 토큰 계산도 검증한다.
  const survey = await fetch(serverUrl + "/surveys/" + COURSES[0].slug + "/");
  assert.equal(survey.status, 200);
  await survey.text();
  const tokenCount = await countInputTokens(
    [{ role: "user", content: "hello" }],
    "openai/gpt-4o",
  );
  assert.ok(
    Number.isSafeInteger(tokenCount.inputTokens) && tokenCount.inputTokens > 0,
  );
  console.log("LCT_WATCH_WORKERS_OK");
} catch (error) {
  console.error(error);
  console.error("LCT_WATCH_WORKERS_FAILED");
  process.exitCode = 1;
} finally {
  server.closeEventStreams();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
