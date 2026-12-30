import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import WebSocket from "ws";
import {
  createLectureServer,
  TEST_ACCESS_CODE,
} from "../../test-support/studentAuth.js";
import { post } from "../../../extension/chrome-extension/src/protocol.js";

const extensionPath = resolve(
  import.meta.dirname,
  "../../../extension/vscode-extension/src/extension.js",
);
const extensionRequire = createRequire(extensionPath);
const { setup } = extensionRequire("../test-support/vscodeHarness.cjs");
const source = readFileSync(extensionPath, "utf8");
const LOCAL_SERVER = "http://127.0.0.1:3000";

async function waitForResult(check, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 30));
  } while (Date.now() < deadline);
  throw Error("Expected dashboard work data did not arrive");
}

for (const startupScenario of ["normal", "queue", "initialize", "trust"]) {
  test(`development Chrome pairing delivers and updates dashboard data (${startupScenario})`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "lct-dev-integration-"));
    let deactivate;
    let dashboardSocket;
    const server = createLectureServer({
      developmentMode: true,
      telemetryRoot: root,
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
      await deactivate?.();
      dashboardSocket?.terminate();
      server.closeEventStreams();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(root, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    const dashboardEvents = [];
    dashboardSocket = new WebSocket(
      base.replace("http:", "ws:") + "/api/dashboard/socket?studentDelta=1",
    );
    dashboardSocket.on("message", (bytes) =>
      dashboardEvents.push(JSON.parse(bytes.toString())),
    );
    await once(dashboardSocket, "open");
    const chrome = { serverUrl: base, clientId: randomUUID() };
    const chromeFetch = (url, init) =>
      fetch(url, {
        ...init,
        headers: {
          ...init.headers,
          Origin: "chrome-extension://" + "a".repeat(32),
        },
      });
    Object.assign(
      chrome,
      await post(
        chrome,
        "connect",
        { chromeOwner: true, attendanceMode: "onsite", seatNumber: 1 },
        randomUUID(),
        TEST_ACCESS_CODE,
        chromeFetch,
      ),
    );
    const { ticket } = await post(
      chrome,
      "chrome/editor-ticket",
      { workSharingAllowed: true, aiAnalysisAllowed: false },
      randomUUID(),
      undefined,
      chromeFetch,
    );
    const state = setup();
    const { vscode } = state;
    vscode.workspace.workspaceFolders[0].uri.fsPath = root;
    const trustListeners = new Set();
    vscode.workspace.onDidGrantWorkspaceTrust = (listener) => {
      trustListeners.add(listener);
      return { dispose: () => trustListeners.delete(listener) };
    };
    vscode.workspace.isTrusted = startupScenario !== "trust";
    const messages = [];
    const statusBar = { show() {} };
    Object.assign(vscode.window, {
      createStatusBarItem: () => statusBar,
      createOutputChannel: () => ({
        appendLine: (line) => messages.push(line),
      }),
      showWarningMessage: (line) => messages.push(line),
      showErrorMessage: (line) => messages.push(line),
      showInformationMessage: (line) => messages.push(line),
    });
    vscode.StatusBarAlignment = { Left: 1 };
    vscode.commands = { registerCommand: () => ({ dispose() {} }) };
    const module = { exports: {} };
    let startupFailures = 0;
    let sharingConfirmed = false;
    let uploadedBeforeSharing = false;
    const heartbeatStates = [];
    let launch = {
      identity: {
        serverUrl: LOCAL_SERVER,
        clientId: chrome.clientId,
        seatId: chrome.seatId,
        runId: chrome.runId,
        ticket,
      },
    };
    runInNewContext(source, {
      module,
      URL,
      Buffer,
      AbortController,
      AbortSignal,
      setTimeout,
      clearTimeout,
      process,
      require(name) {
        if (name === "vscode") return vscode;
        if (name === "ws") return undefined;
        if (name === "./capture/workSnapshots") {
          const actual = state.load("workSnapshots.js");
          return {
            createWorkSnapshots(options) {
              const collector = actual.createWorkSnapshots(options);
              if (startupScenario === "initialize" && startupFailures++ === 0)
                collector.initialize = async () => {
                  throw Error("Temporary collector initialization failure");
                };
              return collector;
            },
          };
        }
        if (name === "./network/snapshotQueue" && startupScenario === "queue") {
          const actual = extensionRequire(name);
          return {
            ...actual,
            createScopedSnapshotQueue(...args) {
              if (startupFailures++ === 0) {
                const queue = actual.createScopedSnapshotQueue(...args);
                return {
                  ...queue,
                  ready: queue.ready.then(() => {
                    throw Error("Temporary local queue startup failure");
                  }),
                };
              }
              return actual.createScopedSnapshotQueue(...args);
            },
          };
        }
        if (name === "./network/developmentWorkspace")
          return {
            ...extensionRequire(name),
            takeDevelopmentLaunch: () => {
              const pending = launch;
              launch = null;
              return pending;
            },
          };
        if (name === "./network/httpClient") {
          const client = extensionRequire(name);
          return {
            ...client,
            async requestJson(url, options) {
              if (url.endsWith("/work:sync") && !sharingConfirmed)
                uploadedBeforeSharing = true;
              if (url.endsWith("/heartbeat")) {
                const sharing = JSON.parse(options.body).body
                  .workSharingAllowed;
                heartbeatStates.push(sharing);
                // 초기 업로드 예약보다 공유 준비 확인이 늦어지는 상황을 재현한다.
                if (sharing && !sharingConfirmed)
                  await new Promise((resolve) => setTimeout(resolve, 300));
                const response = await client.requestJson(
                  url.replace(LOCAL_SERVER, base),
                  options,
                );
                if (response.ok) sharingConfirmed = sharing;
                return response;
              }
              return client.requestJson(
                url.replace(LOCAL_SERVER, base),
                options,
              );
            },
          };
        }
        return extensionRequire(name);
      },
    });
    module.exports.activate({
      subscriptions: [],
      globalStorageUri: { fsPath: root },
    });
    deactivate = module.exports.deactivate;
    const listUrl =
      base + "/api/dashboard/work-snapshots?view=list&seatId=" + chrome.seatId;
    const list = async () => (await fetch(listUrl)).json();
    const detail = async (data) =>
      (
        await fetch(
          base +
            "/api/dashboard/work-snapshots?" +
            new URLSearchParams({
              view: "sync-detail",
              seatId: chrome.seatId,
              sessionId: data.sessionId,
              snapshotId: data.liveWorkspace.snapshotId,
            }),
        )
      ).json();
    try {
      if (startupScenario === "trust") {
        await waitForResult(() => heartbeatStates.includes(false));
        assert.equal((await list()).liveWorkspace.snapshotId, null);
        assert.equal(sharingConfirmed, false);
        vscode.workspace.isTrusted = true;
        for (const listener of trustListeners) listener();
      }
      const initial = await waitForResult(async () => {
        const result = await list();
        return result.liveWorkspace?.snapshotId && result;
      });
      if (["queue", "initialize"].includes(startupScenario))
        assert.ok(startupFailures >= 2);
      assert.equal(uploadedBeforeSharing, false);
      await waitForResult(() =>
        dashboardEvents.some(
          ({ event, payload }) =>
            event === "students:delta" &&
            payload.upsert.some(
              (student) =>
                student.seatId === chrome.seatId &&
                student.editorWorkReady === true,
            ),
        ),
      );
      assert.ok(
        dashboardEvents.some(
          ({ event, payload }) =>
            event === "work:changed" && payload.seatId === chrome.seatId,
        ),
      );
      const first = await detail(initial);
      assert.equal(
        first.sources.find(({ file }) => file === "main.py")?.content,
        "print(1)",
      );
      assert.ok(first.projectFiles.includes("main.py"));
      state.setText("print(2)");
      state.events.save(state.doc);
      const updated = await waitForResult(async () => {
        const result = await list();
        return (
          result.liveWorkspace?.snapshotId !==
            initial.liveWorkspace.snapshotId &&
          result.liveWorkspace?.snapshotId &&
          result
        );
      });
      const saved = await detail(updated);
      assert.equal(
        saved.sources.find(({ file }) => file === "main.py")?.content,
        "print(2)",
      );
    } catch (error) {
      console.error(messages, statusBar.text, await list());
      throw error;
    }
  });
}

test("development launch resumes in an empty window, then collects from a different folder after reopening", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "lct-dev-reconnect-"));
  const projectRoot = resolve(import.meta.dirname, "../../..");
  const practiceFolder = join(projectRoot, "test-workspace");
  const workspace = extensionRequire("./network/developmentWorkspace");
  const { readProcessTable, processIdentity } = extensionRequire(
    "./network/processIdentity",
  );
  const processTable = readProcessTable();
  const terminal = processIdentity(processTable.get(process.pid));
  const hosts = new Set();
  const server = createLectureServer({
    developmentMode: true,
    telemetryRoot: root,
    developmentLaunch: async (identity) => {
      workspace.writeDevelopmentLaunch(projectRoot, identity, root);
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const host of hosts) await host.deactivate();
    server.closeEventStreams();
    server.closeAllConnections();
    await new Promise((resolveClose) => server.close(resolveClose));
    await rm(root, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const chrome = { serverUrl: base, clientId: randomUUID() };
  const chromeFetch = (url, init) =>
    fetch(url, {
      ...init,
      headers: {
        ...init.headers,
        Origin: "chrome-extension://" + "a".repeat(32),
      },
    });
  Object.assign(
    chrome,
    await post(
      chrome,
      "connect",
      { chromeOwner: true, attendanceMode: "onsite", seatNumber: 1 },
      randomUUID(),
      TEST_ACCESS_CODE,
      chromeFetch,
    ),
  );
  const chromeCall = (action, body = {}) =>
    post(chrome, action, body, randomUUID(), undefined, chromeFetch);
  const { ticket } = await chromeCall("chrome/editor-ticket", {
    workSharingAllowed: true,
    aiAnalysisAllowed: false,
  });
  const identity = {
    serverUrl: LOCAL_SERVER,
    clientId: chrome.clientId,
    seatId: chrome.seatId,
    runId: chrome.runId,
    ticket,
  };
  assert.equal(
    (
      await chromeFetch(base + "/dashboard/dev-editor", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ticket,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(identity),
      })
    ).status,
    204,
  );

  // 모의 SecretStorage만 창 사이에서 공유하고 인증 및 작업 데이터는 실제 서버와 통신한다.
  const secrets = new Map();
  const secretStorage = {
    get: async (key) => secrets.get(key),
    store: async (key, value) => secrets.set(key, value),
    delete: async (key) => secrets.delete(key),
  };
  const calls = [];
  function openHost(folderPath, content, serverTerminal = false) {
    const state = setup();
    const { vscode } = state;
    state.setText(content);
    const folder = vscode.workspace.workspaceFolders[0];
    const workspaceListeners = new Set();
    vscode.workspace.onDidChangeWorkspaceFolders = (listener) => {
      workspaceListeners.add(listener);
      return { dispose: () => workspaceListeners.delete(listener) };
    };
    function setFolder(nextFolderPath) {
      folder.uri.fsPath = nextFolderPath;
      vscode.workspace.workspaceFolders = nextFolderPath ? [folder] : [];
    }
    setFolder(folderPath);
    const statusBar = { show() {} };
    const errors = [];
    Object.assign(vscode.window, {
      terminals: serverTerminal
        ? [{ processId: Promise.resolve(process.pid) }]
        : [],
      createStatusBarItem: () => statusBar,
      showWarningMessage: (message) => errors.push(message),
      showErrorMessage: (message) => errors.push(message),
      showInformationMessage: () => {},
    });
    vscode.StatusBarAlignment = { Left: 1 };
    vscode.commands = { registerCommand: () => ({ dispose() {} }) };
    const module = { exports: {} };
    runInNewContext(source, {
      module,
      URL,
      Buffer,
      AbortController,
      AbortSignal,
      setTimeout,
      clearTimeout,
      process,
      require(name) {
        if (name === "vscode") return vscode;
        if (name === "ws") return undefined;
        if (name === "./network/processIdentity")
          return {
            ...extensionRequire(name),
            refreshProcessTable: async () => processTable,
          };
        if (name === "./capture/workSnapshots")
          return state.load("workSnapshots.js");
        if (name === "./network/developmentWorkspace")
          return {
            ...workspace,
            readLocalServerRuntime: () => ({
              projectRoot,
              runId: chrome.runId,
              developmentMode: true,
              ancestors: [terminal],
            }),
            takeDevelopmentLaunch: (folders) =>
              workspace.takeDevelopmentLaunch(folders, root),
            registerWindow: (hostId, folders, options) =>
              workspace.registerWindow(hostId, folders, {
                ...options,
                home: root,
              }),
            unregisterWindow: (hostId) =>
              workspace.unregisterWindow(hostId, root),
            takeTargetedLaunch: (hostId) =>
              workspace.takeTargetedLaunch(hostId, root),
            takeWindowLaunch: (folders) =>
              workspace.takeWindowLaunch(
                folders,
                root,
                Date.now(),
                projectRoot,
              ),
          };
        if (name === "./network/httpClient") {
          const client = extensionRequire(name);
          return {
            ...client,
            async requestJson(url, options) {
              calls.push({ url, body: JSON.parse(options.body).body });
              return client.requestJson(
                url.replace(LOCAL_SERVER, base),
                options,
              );
            },
          };
        }
        return extensionRequire(name);
      },
    });
    module.exports.activate({
      subscriptions: [],
      secrets: secretStorage,
      globalStorageUri: { fsPath: root },
    });
    const host = {
      statusBar,
      errors,
      openFolder(nextFolderPath, nextContent) {
        state.setText(nextContent);
        setFolder(nextFolderPath);
        for (const listener of [...workspaceListeners]) listener();
      },
      async deactivate() {
        hosts.delete(host);
        await module.exports.deactivate();
      },
    };
    hosts.add(host);
    return host;
  }
  const list = async () =>
    (
      await fetch(
        base +
          "/api/dashboard/work-snapshots?view=list&seatId=" +
          chrome.seatId,
      )
    ).json();
  const snapshot = async () => (await list()).liveWorkspace?.snapshotId;
  const sourceFor = async (snapshotId) => {
    const data = await list();
    const params = new URLSearchParams({
      view: "sync-detail",
      seatId: chrome.seatId,
      sessionId: data.sessionId,
      snapshotId,
    });
    const detail = await (
      await fetch(base + "/api/dashboard/work-snapshots?" + params)
    ).json();
    return detail.sources?.find(({ file }) => file === "main.py")?.content;
  };
  const first = openHost(practiceFolder, "print(1)");
  const firstSnapshot = await waitForResult(snapshot);
  assert.equal(await sourceFor(firstSnapshot), "print(1)");
  await first.deactivate();
  assert.equal((await chromeCall("chrome/state")).editorConnected, false);

  const excluded = openHost(projectRoot, "server source", true);
  const callsBefore = calls.length;
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  assert.equal(calls.length, callsBefore);
  await excluded.deactivate();

  // 같은 프로젝트 경로의 다른 창은 연결되지만 서버 소스는 수집하지 않는다.
  const blank = openHost(projectRoot, "server source must not be shared");
  await waitForResult(() => blank.statusBar.text?.includes("연결됨"));
  await waitForResult(() =>
    calls.some(
      ({ url, body }) =>
        url.endsWith("/heartbeat") && body.workSharingAllowed === false,
    ),
  );
  assert.equal((await chromeCall("chrome/state")).editorConnected, true);
  assert.equal(await snapshot(), null);
  blank.openFolder(root, "print(2)");
  const secondSnapshot = await waitForResult(snapshot);
  assert.notEqual(secondSnapshot, firstSnapshot);
  assert.equal(await sourceFor(secondSnapshot), "print(2)");

  // 연결된 수집기가 있더라도 보호 폴더로 바꾸면 데이터 공유를 중단하고 편집기 연결을 유지한다.
  blank.openFolder(projectRoot, "protected server source");
  await waitForResult(async () => (await snapshot()) === null);
  assert.equal((await chromeCall("chrome/state")).editorConnected, true);
  blank.openFolder(root, "print(2.5)");
  const resumedSnapshot = await waitForResult(snapshot);
  assert.notEqual(resumedSnapshot, secondSnapshot);
  assert.equal(await sourceFor(resumedSnapshot), "print(2.5)");
  await blank.deactivate();

  const reopened = openHost(root, "print(3)");
  const thirdSnapshot = await waitForResult(snapshot);
  assert.notEqual(thirdSnapshot, secondSnapshot);
  assert.equal(await sourceFor(thirdSnapshot), "print(3)");
  assert.equal(
    calls.filter(({ url }) => url.endsWith("/editor/pair")).length,
    1,
  );
  assert.equal(
    calls.filter(({ url }) => url.endsWith("/editor/resume")).length,
    2,
  );
  assert.equal(reopened.errors.length, 0);
  assert.equal((await chromeCall("chrome/state")).editorConnected, true);
  await reopened.deactivate();
});
