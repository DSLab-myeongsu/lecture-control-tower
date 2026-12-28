import { createHash } from "node:crypto";
import {
  readFile,
  readdir,
  mkdir,
  writeFile,
  rm,
  stat,
} from "node:fs/promises";
import { resolve, relative, sep, dirname } from "node:path";
import { projectRoot } from "./project-paths.mjs";

export const productionArtifacts = {
  dashboard: "dashboard/dist",
  chrome: "extension/chrome-extension/.output/chrome-mv3",
  vscode: "extension/vscode-extension/dist/lecture-control-tower.vsix",
};
export const buildManifest = "build/production.json";

async function fileEntries(root, path) {
  const absolute = resolve(root, path);
  const entry = await stat(absolute);
  if (entry.isFile()) {
    const bytes = await readFile(absolute);
    if (!bytes.length) throw new Error(`Empty artifact: ${path}`);
    return [
      [
        relative(root, absolute).split(sep).join("/"),
        createHash("sha256").update(bytes).digest("hex"),
      ],
    ];
  }
  const names = (await readdir(absolute)).sort();
  return (
    await Promise.all(
      names.map((name) => fileEntries(root, resolve(absolute, name))),
    )
  ).flat();
}

async function collectArtifacts(root) {
  const { dashboard, chrome, vscode } = productionArtifacts;
  const read = (path) => readFile(resolve(root, path));
  const index = (await read(`${dashboard}/index.html`)).toString();
  const dashboardAssets = [
    ...index.matchAll(/(?:src|href)="\/dashboard\/([^"]+)"/g),
  ].map((match) => match[1]);
  if (!dashboardAssets.some((asset) => asset.endsWith(".js")))
    throw new Error("Dashboard entry bundle missing");
  for (const asset of dashboardAssets) await read(`${dashboard}/${asset}`);
  const manifest = JSON.parse(await read(`${chrome}/manifest.json`));
  if (manifest.manifest_version !== 3)
    throw new Error("Invalid Chrome manifest");
  for (const file of [
    manifest.background.service_worker,
    manifest.action.default_popup,
    "build-id.json",
    "share.html",
    "instructor.html",
    ...manifest.content_scripts.flatMap((entry) => entry.js),
    ...manifest.web_accessible_resources.flatMap((entry) => entry.resources),
  ])
    await read(`${chrome}/${file}`);
  const vsix = await read(vscode);
  if (vsix.subarray(0, 4).toString("hex") !== "504b0304")
    throw new Error("Invalid VSIX package");
  const entries = (
    await Promise.all(
      Object.values(productionArtifacts).map((path) => fileEntries(root, path)),
    )
  ).flat();
  return Object.fromEntries(
    entries.sort(([left], [right]) => left.localeCompare(right, "en")),
  );
}

// 전체 빌드가 성공한 경우에만 운영용 결과물의 검증 정보를 기록한다.
export async function invalidateProductionBuild(root = projectRoot) {
  await rm(resolve(root, buildManifest), { force: true });
}

export async function recordProductionBuild(root = projectRoot) {
  const files = await collectArtifacts(root);
  const path = resolve(root, buildManifest);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ version: 1, files }, null, 2) + "\n");
}

export async function verifyProductionBuild(root = projectRoot) {
  try {
    const saved = JSON.parse(
      await readFile(resolve(root, buildManifest), "utf8"),
    );
    const actual = await collectArtifacts(root);
    if (
      saved.version !== 1 ||
      JSON.stringify(saved.files) !== JSON.stringify(actual)
    )
      throw new Error("Artifact integrity check failed");
  } catch (error) {
    throw new Error(
      `Production build missing or invalid: ${error.code ?? error.message}. Run npm run build first.`,
    );
  }
}
