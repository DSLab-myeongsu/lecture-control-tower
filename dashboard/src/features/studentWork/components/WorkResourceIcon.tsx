import {
  BookOpen,
  Database,
  File,
  FileArchive,
  FileCode,
  FileImage,
  FileJson,
  FileLock,
  FileMusic,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  FolderArchive,
  FolderCode,
  FolderCog,
  FolderGit,
  FolderOpen,
  FolderSearch,
  GitBranch,
  Package,
  Settings,
  Terminal,
} from "lucide-react";
import { getFileIcon, getFolderIcon } from "../utils/resourceIcons";

const fileIcons = {
  code: FileCode,
  notebook: BookOpen,
  json: FileJson,
  text: FileText,
  image: FileImage,
  spreadsheet: FileSpreadsheet,
  archive: FileArchive,
  audio: FileMusic,
  video: FileVideo,
  database: Database,
  settings: Settings,
  git: GitBranch,
  package: Package,
  terminal: Terminal,
  lock: FileLock,
  file: File,
};

const folderIcons = {
  source: FolderCode,
  test: FolderSearch,
  config: FolderCog,
  git: FolderGit,
  assets: Folder,
  docs: Folder,
  build: FolderArchive,
  folder: Folder,
};

export function WorkFileIcon({
  file,
  size = 15,
}: {
  file: string;
  size?: number;
}) {
  const descriptor = getFileIcon(file);
  const Icon = fileIcons[descriptor.kind];
  if (descriptor.label) {
    // 언어 표식은 작은 탭과 트리에서도 색상 및 문자로 구분한다.
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className="lct-work-resource-icon"
        aria-hidden="true"
      >
        <rect
          x="0.5"
          y="1.5"
          width="15"
          height="13"
          rx="2.5"
          fill={descriptor.color}
        />
        <text
          x="8"
          y="11"
          fill="#252526"
          textAnchor="middle"
          fontWeight="800"
          fontSize={descriptor.label.length > 2 ? 6.3 : 8.5}
          fontFamily="system-ui, sans-serif"
        >
          {descriptor.label}
        </text>
      </svg>
    );
  }
  return (
    <Icon
      size={size}
      color={descriptor.color}
      style={{ color: descriptor.color }}
      className="lct-work-resource-icon"
      aria-hidden="true"
    />
  );
}

export function WorkFolderIcon({ folder }: { folder: string }) {
  const descriptor = getFolderIcon(folder);
  const Icon = folderIcons[descriptor.kind];
  // 유형별 아이콘은 유지하면서 일반 폴더의 열림 상태도 표시한다.
  return descriptor.kind === "folder" ? (
    <>
      <Folder
        size={15}
        fill={descriptor.color}
        style={{ color: descriptor.color }}
        className="lct-work-resource-icon lct-folder-closed"
        aria-hidden="true"
      />
      <FolderOpen
        size={15}
        style={{ color: descriptor.color }}
        className="lct-work-resource-icon lct-folder-open"
        aria-hidden="true"
      />
    </>
  ) : (
    <Icon
      size={15}
      style={{ color: descriptor.color }}
      className="lct-work-resource-icon"
      aria-hidden="true"
    />
  );
}
