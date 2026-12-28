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

test("compiling the shared VS Code source does not modify the packaged VSIX", async (context) => {
  const { root, put } = await fixture(context);
  await recordProductionBuild(root);
  await put(
    "extension/vscode-extension/dist/extension/extension.js",
    "changed",
  );
  await verifyProductionBuild(root);
});

test("a changed or missing production file requires an explicit rebuild", async (context) => {
  const { root, put } = await fixture(context);
  await recordProductionBuild(root);
  await put(`${productionArtifacts.chrome}/background.js`, "corrupted");
  await assert.rejects(
    verifyProductionBuild(root),
    /integrity check failed.*npm run build/i,
  );
  await rm(resolve(root, productionArtifacts.vscode));
  await assert.rejects(verifyProductionBuild(root), /npm run build/);
  await assert.rejects(recordProductionBuild(root));
});
