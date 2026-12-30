const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { runInNewContext } = require("node:vm");
const root = join(__dirname, "../src/capture");
function setup() {
  const events = {},
    cache = new Map();
  let text = "print(1)",
    diagnostics = [],
    reads = 0;
  const uri = (path) => ({
    scheme: "file",
    path,
    toString() {
      return "file://" + path;
    },
  });
  const folder = { name: "lab", index: 0, uri: uri("/lab") };
  const file = uri("/lab/main.py");
  const link = uri("/lab/link.py");
  const doc = {
    uri: file,
    languageId: "python",
    getText: () => text,
    lineCount: 1,
    isDirty: true,
  };
  const listenerSets = {};
  const event = (name) => (callback) => {
    let set = listenerSets[name];
    if (!set) {
      set = new Set();
      listenerSets[name] = set;
      events[name] = (...args) => {
        for (const fn of [...set]) fn(...args);
      };
    }
    set.add(callback);
    return {
      dispose() {
        set.delete(callback);
        if (set.size === 0) {
          delete listenerSets[name];
          delete events[name];
        }
      },
    };
  };
  const vscode = {
    version: "1.100.0",
    Uri: { joinPath: (base, part) => uri(base.path + "/" + part) },
    FileType: { File: 1, Directory: 2, SymbolicLink: 64 },
    env: {},
    extensions: { all: [] },
    workspace: {
      isTrusted: true,
      workspaceFolders: [folder],
      getWorkspaceFolder: (target) =>
        target?.path?.startsWith("/lab") ? folder : undefined,
      asRelativePath: (target) => target.path.replace(/^\/lab\/?/, ""),
      textDocuments: [doc],
      notebookDocuments: [],
      findFiles: async () => [file, link],
      fs: {
        stat: async (target) => ({
          type:
            target.path === "/lab"
              ? 2
              : target.path.endsWith("link.py")
                ? 65
                : 1,
          size: 4,
          mtime: 0,
          ctime: 0,
        }),
        readFile: async () => {
          reads++;
          return Buffer.from("disk");
        },
      },
      onDidChangeTextDocument: event("edit"),
      onDidSaveTextDocument: event("save"),
      onDidSaveNotebookDocument: event("notebookSave"),
      onDidChangeNotebookDocument: event("notebookChange"),
    },
    window: {
      activeTextEditor: {
        document: doc,
        selection: { active: { line: 0, character: 0 } },
      },
      visibleTextEditors: [{ document: doc }],
      tabGroups: { all: [] },
      terminals: [],
      onDidStartTerminalShellExecution: event("start"),
      onDidEndTerminalShellExecution: event("end"),
      onDidOpenTerminal: event("terminalOpen"),
      onDidChangeTerminalShellIntegration: event("shellIntegrationChange"),
      onDidCloseTerminal: event("close"),
    },
    tasks: { taskExecutions: [], onDidEndTaskProcess: event("taskEnd") },
    TaskScope: { Workspace: 2 },
    debug: {},
    languages: {
      getDiagnostics: () => diagnostics,
      onDidChangeDiagnostics: event("diagnostics"),
    },
  };

  function createTestDeliveryQueue() {
    let snapshots = [];
    const remove = (ids) => {
      snapshots = snapshots.filter((snapshot) => !ids.includes(snapshot.id));
    };
    return {
      enqueue: (snapshot) => snapshots.push(snapshot),
      pending: () => snapshots.slice(0, 1),
      acknowledge: remove,
      reject: remove,
    };
  }
  function load(name) {
    if (cache.has(name)) return cache.get(name);
    const module = { exports: {} };
    runInNewContext(readFileSync(join(root, name), "utf8"), {
      module,
      Buffer,
      setTimeout,
      clearTimeout,
      AbortController,
      AbortSignal,
      require(request) {
        if (request === "vscode") return vscode;
        if (request.startsWith("./"))
          return load(
            request.slice(2) +
              (request.endsWith(".cjs") || request.endsWith(".js")
                ? ""
                : ".js"),
          );
        return require(request);
      },
    });
    if (name === "workSnapshots.js") {
      const create = module.exports.createWorkSnapshots;
      module.exports.createWorkSnapshots = (options = {}) =>
        create({ deliveryQueue: createTestDeliveryQueue(), ...options });
    }
    cache.set(name, module.exports);
    return module.exports;
  }
  return {
    vscode,
    events,
    doc,
    load,
    uri,
    setText: (value) => {
      text = value;
    },
    setDiagnostics: (value) => {
      diagnostics = value;
    },
    reads: () => reads,
  };
}
async function waitFor(predicate, timeoutMs = 1000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt >= timeoutMs)
      throw Error("Expected event did not arrive");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
module.exports = { setup, waitFor };
