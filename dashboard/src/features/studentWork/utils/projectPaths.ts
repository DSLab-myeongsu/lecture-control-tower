// 표시 전용 경로: 수집된 워크스페이스 이름과 정확히 일치하는 첫 경로 요소만 제거한다.
export function getRelativeFilePath(
  file: string,
  projectRootNames: string[] = [],
): string {
  const normalizedPath = file.replace(/\\/g, "/").replace(/^\/+/, "");
  const separator = normalizedPath.indexOf("/");
  if (
    separator >= 0 &&
    projectRootNames.includes(normalizedPath.slice(0, separator))
  ) {
    return normalizedPath.slice(separator + 1);
  }
  return normalizedPath;
}

// 열린 파일 및 오류 파일의 모든 상위 폴더만 확장 대상으로 지정한다.
export function getExpandedFolderPaths(
  files: (string | null | undefined)[],
): Set<string> {
  const expandedPaths = new Set<string>();
  for (const file of files) {
    if (!file) continue;
    const segments = file.split("/");
    for (let depth = 1; depth < segments.length; depth++) {
      expandedPaths.add(segments.slice(0, depth).join("/"));
    }
  }
  return expandedPaths;
}

interface ExplorerSnapshot {
  activeFile: string | null;
  openEditorFiles?: string[] | null;
  trigger: string;
  triggerFile: string | null;
  diagnostics: { file: string; severity: string }[];
}

// 현재 실제 탭, 활성 편집기, 오류 파일만 사용한다. 기존 tabs에는 내부 로드 문서도 포함된다.
export function getExplorerRevealFiles(
  snapshot: ExplorerSnapshot,
  selectedFile?: string,
): string[] {
  const isExecutionError = [
    "terminal_error",
    "task_error",
    "debug_error",
    "notebook_error",
    "diagnostic_error",
  ].includes(snapshot.trigger);
  return [
    ...new Set(
      [
        selectedFile,
        ...(isExecutionError ? [snapshot.triggerFile] : []),
        snapshot.activeFile,
        ...(snapshot.openEditorFiles ?? []),
        ...snapshot.diagnostics
          .filter((item) => item.severity === "errors")
          .map((item) => item.file),
      ].filter((file): file is string => Boolean(file)),
    ),
  ];
}

// 파일이 없는 디렉터리도 독립적인 탐색기 노드로 구성한다.
export interface FileTreeNode {
  name: string;
  path: string;
  children: FileTreeNode[];
  isFolder: boolean;
}

export function buildFileTree(
  files: string[],
  folders: string[] = [],
): FileTreeNode[] {
  const roots: FileTreeNode[] = [];
  // 형제 노드의 선형 탐색 대신 경로별 인덱스를 사용한다.
  const nodesByPath = new Map<string, FileTreeNode>();
  for (const file of [...folders.map((folder) => folder + "/"), ...files]) {
    let children = roots;
    let path = "";
    const folderPath = file.endsWith("/");
    const segments = file.split("/").filter(Boolean);
    segments.forEach((name, index) => {
      path = path ? `${path}/${name}` : name;
      const isFolder = folderPath || index < segments.length - 1;
      const nodeKey = `${isFolder ? "folder" : "file"}:${path}`;
      let node = nodesByPath.get(nodeKey);
      if (!node) {
        node = { name, path, children: [], isFolder };
        children.push(node);
        nodesByPath.set(nodeKey, node);
      }
      children = node.children;
    });
  }
  const sort = (nodes: FileTreeNode[]) => {
    nodes.sort(
      (first, second) =>
        Number(second.isFolder) - Number(first.isFolder) ||
        first.name.localeCompare(second.name),
    );
    nodes.forEach((node) => sort(node.children));
  };
  sort(roots);
  return roots;
}
