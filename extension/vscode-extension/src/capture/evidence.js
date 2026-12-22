const vscode = require("vscode");
const { stripVTControlCharacters } = require("node:util");

function redactContent(value) {
  return stripVTControlCharacters(String(value ?? ""))
    .replace(
      /-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g,
      "[REDACTED]",
    )
    .replace(
      /(?:["']?(?:api[_ -]?key|password|passwd|secret|token|authorization|client[_-]?secret|access[_-]?key)["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+).*$/gim,
      "[REDACTED]",
    )
    .replace(
      /\b(?:bearer\s+[^\s,;]+|sk-[\w-]{8,}|gh[pousr]_[\w]+|AKIA[A-Z0-9]{16})\b/gi,
      "[REDACTED]",
    )
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(
      /([?&](?:token|key|api_key|password|signature|sig)=)[^\s&#]+/gi,
      "$1[REDACTED]",
    );
}
function activeUri() {
  return (
    vscode.window.activeNotebookEditor?.notebook.uri ??
    vscode.window.activeTextEditor?.document.uri
  );
}
function notebookLocationsForWorkspace() {
  const notebookLocations = new Map();
  for (const notebook of vscode.workspace.notebookDocuments ?? []) {
    notebookLocations.set(notebook.uri.toString(), {
      uri: notebook.uri,
      cellIndex: null,
    });
    try {
      for (const [cellIndex, cell] of notebook.getCells().entries())
        notebookLocations.set(cell.document.uri.toString(), {
          uri: notebook.uri,
          cellIndex,
        });
    } catch {
      /* 손상된 노트북이 다른 진단의 수집을 차단하지 않도록 한다. */
    }
  }
  return notebookLocations;
}
function diagnosticsForWorkspace(
  relativeFile,
  diagnosticRows = vscode.languages.getDiagnostics(),
  dashboard = false,
  notebookLocations = notebookLocationsForWorkspace(),
) {
  const items = [];
  for (const [uri, entries] of diagnosticRows) {
    const location =
      notebookLocations.get(uri.toString()) ??
      (uri.scheme === "vscode-notebook-cell"
        ? [...notebookLocations.values()].find(
            (candidate) =>
              candidate.uri.path === uri.path && candidate.cellIndex === null,
          )
        : undefined);
    // 셀 URI는 작업 공간의 실제 Notebook 파일 URI로 변환한다.
    const resource =
      location?.uri ??
      (uri.scheme === "vscode-notebook-cell"
        ? uri.with?.({ scheme: "file", fragment: "", query: "" })
        : uri);
    const file = resource && relativeFile(resource);
    if (!file) continue;
    for (const entry of entries) {
      if (dashboard && entry.severity !== 0 && entry.severity !== 1) continue;
      items.push({
        file,
        severity:
          ["errors", "warnings", "information", "hints"][entry.severity] ??
          "information",
        message: redactContent(entry.message),
        source: redactContent(entry.source),
        code: redactContent(
          typeof entry.code === "object" ? entry.code?.value : entry.code,
        ),
        column: entry.range.start.character + 1,
        line: entry.range.start.line + 1,
        ...(dashboard
          ? {}
          : {
              endLine: (entry.range.end ?? entry.range.start).line + 1,
              endColumn: (entry.range.end ?? entry.range.start).character + 1,
            }),
        cellIndex: location?.cellIndex ?? null,
      });
    }
  }
  return items;
}
module.exports = {
  redactContent,
  activeUri,
  diagnosticsForWorkspace,
  notebookLocationsForWorkspace,
};
