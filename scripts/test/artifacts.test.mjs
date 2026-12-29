import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname } from "node:path";
import {
  productionArtifacts,
  buildManifest,
  invalidateProductionBuild,
  recordProductionBuild,
  verifyProductionBuild,
} from "../artifacts.mjs";

async function fixture(context) {
  const root = await mkdtemp(resolve(tmpdir(), "lct-build-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const put = async (file, value) => {
    const path = resolve(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value);
  };
  const { dashboard, chrome, vscode } = productionArtifacts;
  await put(
    `${dashboard}/index.html`,
    '<script src="/dashboard/assets/index.js"></script>',
  );
  await put(`${dashboard}/assets/index.js`, "dashboard");
  await put(
    `${chrome}/manifest.json`,
    JSON.stringify({
      manifest_version: 3,
      background: { service_worker: "background.js" },
      action: { default_popup: "popup.html" },
      content_scripts: [{ js: ["content.js"] }],
      web_accessible_resources: [{ resources: ["assistant.webp"] }],
    }),
  );
  for (const file of [
    "background.js",
    "popup.html",
    "content.js",
    "assistant.webp",
    "build-id.json",
    "share.html",
    "instructor.html",
  ])
    await put(`${chrome}/${file}`, file);
  await put(vscode, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x01]));
  return { root, put };
}

test("validation requires a completed production build and never modifies artifacts", async (context) => {
  const { root } = await fixture(context);
  await assert.rejects(verifyProductionBuild(root), /npm run build/);
  await recordProductionBuild(root);
  const manifest = await readFile(resolve(root, buildManifest));
  await verifyProductionBuild(root);
  assert.deepEqual(await readFile(resolve(root, buildManifest)), manifest);
  await invalidateProductionBuild(root);
  await assert.rejects(verifyProductionBuild(root), /npm run build/);
});

test("development output changes do not invalidate production artifacts", async (context) => {
  const { root, put } = await fixture(context);
  await recordProductionBuild(root);
  const manifest = await readFile(resolve(root, buildManifest));
  await put(
    "extension/vscode-extension/dist/development/extension/extension.js",
    "changed",
  );
  await put(
    "extension/chrome-extension/.output/development/chrome-mv3/background.js",
    "changed",
  );
  await put("dashboard/node_modules/.vite/deps/react.js", "changed");
  await verifyProductionBuild(root);
  assert.deepEqual(await readFile(resolve(root, buildManifest)), manifest);
});

test("a changed or missing production file requires an explicit rebuild", async (context) => {
  const { root, put } = await fixture(context);
  await recordProductionBuild(root);
  await put(`${productionArtifacts.chrome}/background.js`, "corrupted");
  await assert.rejects(
    verifyProductionBuild(root),
    /\[Chrome\] 해시 불일치: .*background\.js[\s\S]*npm run build/,
  );
  await rm(resolve(root, productionArtifacts.vscode));
  await assert.rejects(
    verifyProductionBuild(root),
    /\[VS Code\] 파일 또는 경로 누락: .*\.vsix[\s\S]*npm run build/,
  );
  await assert.rejects(recordProductionBuild(root), /\[VS Code\]/);
});

test("extra production files and missing dashboard entry are reported by component", async (context) => {
  const { root, put } = await fixture(context);
  await recordProductionBuild(root);
  await put(`${productionArtifacts.chrome}/stale.js`, "stale");
  await assert.rejects(
    verifyProductionBuild(root),
    /\[Chrome\] 예상 외 파일: .*stale\.js/,
  );
  await rm(resolve(root, productionArtifacts.dashboard, "index.html"));
  await assert.rejects(
    verifyProductionBuild(root),
    /\[Dashboard\] 파일 또는 경로 누락: .*index\.html/,
  );
});

test("manifest key order does not cause a rebuild, but malformed metadata does", async (context) => {
  const { root, put } = await fixture(context);
  await recordProductionBuild(root);
  const saved = JSON.parse(
    await readFile(resolve(root, buildManifest), "utf8"),
  );
  saved.files = Object.fromEntries(Object.entries(saved.files).reverse());
  await put(buildManifest, JSON.stringify(saved));
  await verifyProductionBuild(root);
  await put(buildManifest, "{");
  await assert.rejects(
    verifyProductionBuild(root),
    /\[Build\] 운영 빌드 검증 정보 형식 오류: .*production\.json.*npm run build/,
  );
});
