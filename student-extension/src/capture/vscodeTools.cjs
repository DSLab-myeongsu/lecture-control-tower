// README의 Agent Tool 목록과 일치하는 읽기 전용 계약. 서버와 VSIX에 동일하게 배포한다.
const file = { type: "string" };
const offset = { type: "integer", minimum: 0, maximum: 2000 };
const definitions = [
  [
    "get_diagnostics",
    "languages.getDiagnostics",
    "Read workspace diagnostics; optionally filter by file; use nextOffset for additional diagnostics.",
    { file, offset },
  ],
  [
    "get_active_document",
    "window.activeTextEditor / window.activeNotebookEditor",
    "Read active file and cursor location.",
    {},
  ],
  [
    "get_open_documents",
    "workspace.textDocuments / window.tabGroups.all",
    "List open editor tabs and loaded documents.",
    {},
  ],
  [
    "read_source_file",
    "TextDocument.getText / workspace.fs.readFile",
    "Read a workspace source file by relative path; unsaved open text takes precedence. Lines are 1-based.",
    {
      file,
      startLine: { type: "integer", minimum: 1 },
      lineCount: { type: "integer", minimum: 1, maximum: 200 },
    },
    ["file"],
  ],
  [
    "get_terminal_status",
    "window.terminals",
    "Read terminal names and shell integration availability.",
    {},
  ],
  [
    "get_terminal_execution",
    "TerminalShellExecution.read / shell execution events",
    "Read the latest observed workspace terminal executions, or retrieve one still-unresolved failed execution by its executionId (including an inferred Task association). Without executionId, use nextOffset for other terminals.",
    { offset, executionId: file },
  ],
  [
    "get_workspace_info",
    "workspace.workspaceFolders / workspace.isTrusted",
    "List workspace folder names and trust state.",
    {},
  ],
  [
    "find_workspace_files",
    "workspace.findFiles / workspace.fs.stat",
    "List verified workspace files, paginated.",
    { offset },
  ],
  [
    "read_directory",
    "workspace.fs.readDirectory / workspace.fs.stat",
    "List immediate entries of a verified workspace directory. Use . for a single workspace root.",
    { directory: file, offset },
    ["directory"],
  ],
  [
    "get_notebook_documents",
    "workspace.notebookDocuments",
    "List open workspace notebooks.",
    {},
  ],
  [
    "get_notebook_cells",
    "NotebookDocument.getCells / TextDocument.getText",
    "Read notebook cell source and language, two cells per page (zero-based offset).",
    { file, offset },
    ["file"],
  ],
  [
    "get_notebook_execution",
    "NotebookCell.outputs / NotebookCell.executionSummary",
    "Read notebook execution status and text outputs, two cells per page.",
    { file, offset },
    ["file"],
  ],
  [
    "get_debug_session",
    "debug.activeDebugSession",
    "Read active workspace debug session name and type.",
    {},
  ],
  [
    "get_debug_execution",
    "debug.registerDebugAdapterTrackerFactory",
    "Read unresolved debugger exception identifiers and observed stopped-event description/text; debugger output is not retained.",
    {},
  ],
  [
    "get_environment_info",
    "version / env.language / env.appName / env.remoteName",
    "Read VS Code environment; does not probe interpreters or process environment variables.",
    {},
  ],
  [
    "get_workspace_configuration",
    "workspace.getConfiguration / WorkspaceConfiguration.get",
    "Read allowlisted non-secret editor and language settings for an explicit workspace file, or unscoped settings when file is omitted. Returns the observed scope and file.",
    { file },
  ],
  [
    "get_extension_info",
    "extensions.all",
    "List extension identifiers, versions and activation state.",
    {},
  ],
  [
    "get_task_execution",
    "tasks.taskExecutions / tasks.onDidStartTaskProcess / tasks.onDidEndTaskProcess / tasks.onDidEndTask / Task.execution / ShellExecution.commandLine / ShellExecution.options",
    "Read running tasks and unresolved task identifiers, names and exit codes; a related terminal execution ID may be inferred from a unique command/cwd/time/exit match. Task output is not retained separately.",
    {},
  ],
];
const tools = definitions.map(
  ([name, api, description, properties, required = []]) => ({
    type: "function",
    function: {
      name,
      description: `${description} VS Code API: ${api}`,
      parameters: {
        type: "object",
        properties,
        required,
        additionalProperties: false,
      },
    },
  }),
);
function validateCall(name, args) {
  const tool = tools.find((item) => item.function.name === name);
  if (!tool || !args || typeof args !== "object" || Array.isArray(args))
    return false;
  const { properties, required } = tool.function.parameters;
  return (
    required.every((key) => Object.hasOwn(args, key)) &&
    Object.entries(args).every(([key, value]) => {
      if (!Object.hasOwn(properties, key)) return false;
      const schema = properties[key];
      if (schema.enum) return schema.enum.includes(value);
      return schema.type === "string"
        ? typeof value === "string" && value.length > 0 && value.length <= 512
        : Number.isSafeInteger(value) &&
            value >= (schema.minimum ?? 0) &&
            value <= (schema.maximum ?? 1000000);
    })
  );
}
// 전체 파일 조회는 대시보드 전용이며 Agent Tool 스키마에는 노출하지 않는다.
function validateDashboardSourceCall(name, args) {
  if (name !== "read_source_file" || !args || typeof args !== "object")
    return false;
  const {
    dashboardOffset,
    dashboardVersion,
    dashboardWorkspaceRoot,
    ...sourceArgs
  } = args;
  return (
    validateCall(name, sourceArgs) &&
    Number.isSafeInteger(dashboardOffset) &&
    dashboardOffset >= 0 &&
    (dashboardWorkspaceRoot === undefined ||
      (typeof dashboardWorkspaceRoot === "string" &&
        /^[a-f0-9]{64}$/.test(dashboardWorkspaceRoot))) &&
    (dashboardOffset === 0
      ? dashboardVersion === undefined
      : typeof dashboardVersion === "string" &&
        /^[a-f0-9]{64}$/.test(dashboardVersion))
  );
}
module.exports = { tools, validateCall, validateDashboardSourceCall };
