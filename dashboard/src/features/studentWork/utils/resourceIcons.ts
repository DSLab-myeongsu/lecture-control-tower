type FileIconKind =
  | "code"
  | "notebook"
  | "json"
  | "text"
  | "image"
  | "spreadsheet"
  | "archive"
  | "audio"
  | "video"
  | "database"
  | "settings"
  | "git"
  | "package"
  | "terminal"
  | "lock"
  | "file";

interface FileIconDescriptor {
  kind: FileIconKind;
  color: string;
  label?: string;
}

const defaultFileIcon: FileIconDescriptor = { kind: "file", color: "#aab3c0" };
const fileTypes: Record<string, FileIconDescriptor> = {
  py: { kind: "code", color: "#ffd166", label: "PY" },
  pyw: { kind: "code", color: "#ffd166", label: "PY" },
  js: { kind: "code", color: "#f7df72", label: "JS" },
  mjs: { kind: "code", color: "#f7df72", label: "JS" },
  cjs: { kind: "code", color: "#f7df72", label: "JS" },
  jsx: { kind: "code", color: "#61dafb", label: "JSX" },
  ts: { kind: "code", color: "#77b7ff", label: "TS" },
  tsx: { kind: "code", color: "#61dafb", label: "TSX" },
  html: { kind: "code", color: "#ff9465", label: "<>" },
  htm: { kind: "code", color: "#ff9465", label: "<>" },
  css: { kind: "code", color: "#bd93f9", label: "#" },
  scss: { kind: "code", color: "#f18dbb", label: "#" },
  java: { kind: "code", color: "#f08b70", label: "JV" },
  c: { kind: "code", color: "#90b7f4", label: "C" },
  cpp: { kind: "code", color: "#90b7f4", label: "C++" },
  h: { kind: "code", color: "#90b7f4", label: "H" },
  cs: { kind: "code", color: "#78cd87", label: "C#" },
  rs: { kind: "code", color: "#e6a280", label: "RS" },
  go: { kind: "code", color: "#62d3e8", label: "GO" },
  rb: { kind: "code", color: "#f47d82", label: "RB" },
  php: { kind: "code", color: "#aeb7f5", label: "PHP" },
  ipynb: { kind: "notebook", color: "#f6a35c" },
  json: { kind: "json", color: "#edcf72" },
  jsonl: { kind: "json", color: "#edcf72" },
  jsonc: { kind: "json", color: "#edcf72" },
  md: { kind: "text", color: "#79b9f4", label: "MD" },
  txt: { kind: "text", color: "#aab3c0" },
  pdf: { kind: "text", color: "#f47d82" },
  csv: { kind: "spreadsheet", color: "#7ad298" },
  tsv: { kind: "spreadsheet", color: "#7ad298" },
  xlsx: { kind: "spreadsheet", color: "#7ad298" },
  sql: { kind: "database", color: "#e8a6e9" },
  db: { kind: "database", color: "#e8a6e9" },
  sqlite: { kind: "database", color: "#e8a6e9" },
  yaml: { kind: "settings", color: "#e8a6e9" },
  yml: { kind: "settings", color: "#e8a6e9" },
  toml: { kind: "settings", color: "#e8a6e9" },
  ini: { kind: "settings", color: "#c8bdad" },
  xml: { kind: "code", color: "#ff9465" },
  ps1: { kind: "terminal", color: "#77b7ff", label: "PS" },
  sh: { kind: "terminal", color: "#7ad298" },
  bat: { kind: "terminal", color: "#7ad298" },
  cmd: { kind: "terminal", color: "#7ad298" },
  lock: { kind: "lock", color: "#c5b9a4" },
};

const namedFiles: Record<string, FileIconDescriptor> = {
  ".gitignore": { kind: "git", color: "#f18b72" },
  ".gitattributes": { kind: "git", color: "#f18b72" },
  ".gitmodules": { kind: "git", color: "#f18b72" },
  "package.json": { kind: "package", color: "#7ad298" },
  "package-lock.json": { kind: "lock", color: "#7ad298" },
  "pyproject.toml": { kind: "package", color: "#ffd166" },
  "requirements.txt": { kind: "package", color: "#ffd166" },
  dockerfile: { kind: "package", color: "#77b7ff" },
  makefile: { kind: "settings", color: "#ff9465" },
};

function baseName(path: string): string {
  return (
    path.replace(/\\/g, "/").split("/").filter(Boolean).at(-1)?.toLowerCase() ??
    ""
  );
}

// 이름이 정해진 설정 파일이 일반 확장자 규칙보다 우선한다.
export function getFileIcon(path: string): FileIconDescriptor {
  const name = baseName(path);
  if (Object.hasOwn(namedFiles, name)) return namedFiles[name];
  if (name === ".env" || name.startsWith(".env."))
    return { kind: "settings", color: "#e8a6e9" };
  const extension = name.includes(".") ? (name.split(".").at(-1) ?? "") : "";
  if (Object.hasOwn(fileTypes, extension)) return fileTypes[extension];
  if (
    ["png", "jpg", "jpeg", "svg", "gif", "webp", "ico", "bmp", "avif"].includes(
      extension,
    )
  )
    return { kind: "image", color: "#a8cf87" };
  if (["zip", "gz", "tar", "7z", "rar", "vsix"].includes(extension))
    return { kind: "archive", color: "#c8bdad" };
  if (["mp3", "wav", "ogg", "flac"].includes(extension))
    return { kind: "audio", color: "#ef9fc9" };
  if (["mp4", "mov", "webm", "avi"].includes(extension))
    return { kind: "video", color: "#bd93f9" };
  return defaultFileIcon;
}

type FolderIconKind =
  "folder" | "source" | "test" | "config" | "git" | "assets" | "docs" | "build";
interface FolderIconDescriptor {
  kind: FolderIconKind;
  color: string;
}

export function getFolderIcon(path: string): FolderIconDescriptor {
  const name = baseName(path);
  if (
    ["src", "source", "lib", "app", "components", "scripts", "server"].includes(
      name,
    )
  )
    return { kind: "source", color: "#77b7ff" };
  if (["test", "tests", "__tests__", "spec", "specs"].includes(name))
    return { kind: "test", color: "#7ad298" };
  if ([".git", ".github"].includes(name))
    return { kind: "git", color: "#f18b72" };
  if (["config", "configs", ".vscode", "settings"].includes(name))
    return { kind: "config", color: "#bd93f9" };
  if (["assets", "images", "img", "public", "static", "media"].includes(name))
    return { kind: "assets", color: "#ef9fc9" };
  if (["docs", "doc", "documentation"].includes(name))
    return { kind: "docs", color: "#79cdb6" };
  if (
    ["dist", "build", "out", "node_modules", ".venv", "__pycache__"].includes(
      name,
    )
  )
    return { kind: "build", color: "#aab3c0" };
  return { kind: "folder", color: "#e6b96b" };
}
