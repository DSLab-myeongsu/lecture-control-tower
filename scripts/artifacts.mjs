import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  readFile,
  readdir,
  mkdir,
  writeFile,
  rm,
  stat,
  open,
} from "node:fs/promises";
import { resolve, relative, sep, dirname } from "node:path";
import { projectRoot } from "./project-paths.mjs";

export const productionArtifacts = {
  dashboard: "dashboard/dist",
  chrome: "extension/chrome-extension/.output/chrome-mv3",
  vscode: "extension/vscode-extension/dist/lecture-control-tower.vsix",
};
export const buildManifest = "build/production.json";

const componentLabels = {
  dashboard: "Dashboard",
  chrome: "Chrome",
  vscode: "VS Code",
};
const relativePath = (root, path) => relative(root, path).split(sep).join("/");

class ArtifactError extends Error {
  constructor(message, rebuild = true) {
    super(message);
    this.rebuild = rebuild;
  }
}

function describeError(root, error) {
  if (error instanceof ArtifactError) return error;
  const path = error.path ? relativePath(root, error.path) : "검증 대상";
  if (["ENOENT", "ENOTDIR"].includes(error.code))
    return new ArtifactError(`파일 또는 경로 누락: ${path}`);
  if (error.code === "EISDIR")
    return new ArtifactError(`파일 형식 오류(디렉터리): ${path}`);
  // 권한이나 잠금 등 일시적인 접근 오류는 재빌드 대상으로 취급하지 않는다.
  return new ArtifactError(
    `파일 검사 실패: ${path} (${error.code ?? error.message}) · 접근 권한 및 파일 사용 상태를 확인하세요.`,
    false,
  );
}

async function fileEntries(root, path) {
  const absolute = resolve(root, path);
  const entry = await stat(absolute);
  if (entry.isFile()) {
    if (!entry.size)
      throw new ArtifactError(`빈 파일: ${relativePath(root, absolute)}`);
    const digest = createHash("sha256");
    // 큰 번들도 전체 파일을 메모리에 올리지 않고 검증한다.
    for await (const chunk of createReadStream(absolute)) digest.update(chunk);
    return [[relativePath(root, absolute), digest.digest("hex")]];
  }
  if (!entry.isDirectory())
    throw new ArtifactError(
      `지원하지 않는 파일 형식: ${relativePath(root, absolute)}`,
    );
  const names = (await readdir(absolute)).sort();
  const entries = [];
  // 동시에 여는 파일 수를 각 구성 요소당 하나로 제한한다.
  for (const name of names)
    entries.push(...(await fileEntries(root, resolve(absolute, name))));
  return entries;
}

async function collectComponent(root, component) {
  const artifact = productionArtifacts[component];
  const read = (path) => readFile(resolve(root, path));
  const requireFile = async (path) => {
    if (!(await stat(resolve(root, path))).isFile())
      throw new ArtifactError(`파일 형식 오류(디렉터리): ${path}`);
  };
  try {
    if (component === "dashboard") {
      const index = (await read(`${artifact}/index.html`)).toString();
      const dashboardAssets = [
        ...index.matchAll(/(?:src|href)="\/dashboard\/([^"]+)"/g),
      ].map((match) => match[1]);
      if (!dashboardAssets.some((asset) => asset.endsWith(".js")))
        throw new ArtifactError(`진입 번들 누락: ${artifact}/index.html`);
      for (const asset of dashboardAssets)
        await requireFile(`${artifact}/${asset}`);
    } else if (component === "chrome") {
      const manifestFile = `${artifact}/manifest.json`;
      const manifestBytes = await read(manifestFile);
      let manifest;
      try {
        manifest = JSON.parse(manifestBytes);
        if (
          manifest.manifest_version !== 3 ||
          typeof manifest.background.service_worker !== "string" ||
          typeof manifest.action.default_popup !== "string" ||
          !Array.isArray(manifest.content_scripts) ||
          !Array.isArray(manifest.web_accessible_resources)
        )
          throw new Error();
      } catch {
        throw new ArtifactError(`MV3 manifest 형식 오류: ${manifestFile}`);
      }
      for (const file of [
        manifest.background.service_worker,
        manifest.action.default_popup,
        "build-id.json",
        "share.html",
        "instructor.html",
        ...manifest.content_scripts.flatMap((entry) => entry?.js ?? []),
        ...manifest.web_accessible_resources.flatMap(
          (entry) => entry?.resources ?? [],
        ),
      ]) {
        if (typeof file !== "string" || !file)
          throw new ArtifactError(`리소스 경로 오류: ${manifestFile}`);
        await requireFile(`${artifact}/${file}`);
      }
    } else {
      const handle = await open(resolve(root, artifact), "r");
      try {
        const signature = Buffer.alloc(4);
        const { bytesRead } = await handle.read(signature, 0, 4, 0);
        if (bytesRead !== 4 || signature.toString("hex") !== "504b0304")
          throw new ArtifactError(`VSIX 패키지 형식 오류: ${artifact}`);
      } finally {
        await handle.close();
      }
    }
    return await fileEntries(root, artifact);
  } catch (error) {
    const issue = describeError(root, error);
    throw new ArtifactError(
      `[${componentLabels[component]}] ${issue.message}`,
      issue.rebuild,
    );
  }
}

async function collectArtifacts(root) {
  const entries = (
    await Promise.all(
      Object.keys(productionArtifacts).map((component) =>
        collectComponent(root, component),
      ),
    )
  ).flat();
  return Object.fromEntries(
    entries.sort(([left], [right]) => left.localeCompare(right, "en")),
  );
}

// 전체 운영 빌드가 성공한 경우에만 무결성 검증 정보를 기록한다.
export async function invalidateProductionBuild(root = projectRoot) {
  await rm(resolve(root, buildManifest), { force: true });
}

export async function recordProductionBuild(root = projectRoot) {
  const files = await collectArtifacts(root);
  const path = resolve(root, buildManifest);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ version: 1, files }, null, 2) + "\n");
}

function belongsToComponent(path, artifact) {
  return path === artifact || path.startsWith(artifact + "/");
}

async function readBuildManifest(root) {
  const content = await readFile(resolve(root, buildManifest), "utf8");
  let saved;
  try {
    saved = JSON.parse(content);
    if (
      saved.version !== 1 ||
      !saved.files ||
      typeof saved.files !== "object" ||
      Array.isArray(saved.files) ||
      !Object.entries(saved.files).every(
        ([path, hash]) =>
          Object.values(productionArtifacts).some((artifact) =>
            belongsToComponent(path, artifact),
          ) &&
          typeof hash === "string" &&
          /^[0-9a-f]{64}$/.test(hash),
      )
    )
      throw new Error();
  } catch {
    throw new ArtifactError(`운영 빌드 검증 정보 형식 오류: ${buildManifest}`);
  }
  return saved.files;
}

export async function verifyProductionBuild(root = projectRoot) {
  let saved;
  try {
    saved = await readBuildManifest(root);
  } catch (error) {
    const issue = describeError(root, error);
    throw new Error(
      `[Build] ${issue.message}${issue.rebuild ? " · npm run build를 실행하세요." : ""}`,
    );
  }

  // 운영 결과물만 검사하고 파일별 차이를 출력한다. 개발 파일과 검증 정보는 수정하지 않는다.
  const issues = [];
  for (const [component, artifact] of Object.entries(productionArtifacts)) {
    try {
      const actual = Object.fromEntries(
        await collectComponent(root, component),
      );
      const expected = Object.keys(saved).filter((path) =>
        belongsToComponent(path, artifact),
      );
      const differences = [
        ...expected
          .filter((path) => !Object.hasOwn(actual, path))
          .map((path) => `파일 누락: ${path}`),
        ...expected
          .filter(
            (path) =>
              Object.hasOwn(actual, path) && saved[path] !== actual[path],
          )
          .map((path) => `해시 불일치: ${path}`),
        ...Object.keys(actual)
          .filter((path) => !Object.hasOwn(saved, path))
          .map((path) => `예상 외 파일: ${path}`),
      ];
      if (differences.length)
        issues.push(
          new ArtifactError(
            `[${componentLabels[component]}] ${differences.join("\n")}`,
          ),
        );
    } catch (error) {
      issues.push(describeError(root, error));
    }
  }
  if (issues.length) {
    const messages = issues.map((issue) => issue.message);
    if (issues.some((issue) => issue.rebuild))
      messages.push(
        "운영용 빌드 결과물을 복구하려면 npm run build를 실행하세요.",
      );
    throw new Error(messages.join("\n"));
  }
}
