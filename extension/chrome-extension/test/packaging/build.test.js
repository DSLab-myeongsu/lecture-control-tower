import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { Script } from "node:vm";
import { pathToFileURL } from "node:url";
import { buildChromeExtension } from "../../build.mjs";
import { extensionOutput, extensionRoot } from "../../vite.config.mjs";

test("unpacked output uses the existing Chrome load path", () => {
  assert.equal(extensionOutput, resolve(extensionRoot, ".output/chrome-mv3"));
});

test("Vite creates complete MV3 bundles and keeps the current connection settings across rebuilds", async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), "lct-chrome-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const outputDirectory = resolve(directory, ".output/chrome-mv3");
  const settingsPath = resolve(directory, ".cache/chrome-build.json");

  const rebuild = (environment) =>
    buildChromeExtension({ outputDirectory, settingsPath, environment });
  const read = (file) => readFile(resolve(outputDirectory, file), "utf8");

  async function checkOutput(publicUrl, launchToken = "", forbidden = []) {
    const manifest = JSON.parse(await read("manifest.json"));
    assert.equal(manifest.manifest_version, 3);
    for (const file of [
      manifest.background.service_worker,
      manifest.action.default_popup,
      ...manifest.content_scripts.flatMap(({ js }) => js),
      ...manifest.web_accessible_resources.flatMap(
        ({ resources }) => resources,
      ),
      "share.html",
      "instructor.html",
    ]) {
      assert.ok(existsSync(resolve(outputDirectory, file)), file);
    }

    const background = await read(manifest.background.service_worker);
    const content = await read(manifest.content_scripts[0].js[0]);
    // Chrome의 일반 스크립트로 실행할 수 있는 독립 번들인지 검증한다.
    for (const script of [background, content]) {
      assert.doesNotThrow(() => new Script(script));
      assert.doesNotMatch(script, /import\.meta|@vite\/client|eval\(/);
    }
    assert.ok(background.includes(publicUrl));
    assert.ok(content.includes("popup.html"));
    assert.ok(content.includes("assistant.webp"));
    if (launchToken) assert.ok(background.includes(launchToken));

    for (const page of ["popup.html", "share.html", "instructor.html"]) {
      const html = await read(page);
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>|@vite\/client/);
      const assets = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map(
        (match) => match[1],
      );
      assert.ok(assets.some((asset) => asset.endsWith(".js")));
      assert.ok(assets.some((asset) => asset.endsWith(".css")));
      for (const asset of assets) {
        assert.match(asset, /^\.\//);
        assert.ok(existsSync(resolve(outputDirectory, asset)), asset);
        if (!asset.endsWith(".js")) continue;
        const javascript = await read(asset);
        assert.doesNotMatch(
          javascript,
          /import\.meta\.env|@vite\/client|eval\(/,
        );
        if (launchToken) assert.ok(!javascript.includes(launchToken));
        for (const value of forbidden) assert.ok(!javascript.includes(value));
      }
    }
    // 여러 페이지가 서버 설정 모듈을 공유하면 Vite가 공통 청크로 분리한다.
    const scripts = await Promise.all(
      (await readdir(resolve(outputDirectory, "assets")))
        .filter((name) => name.endsWith(".js"))
        .map((name) => read("assets/" + name)),
    );
    assert.ok(scripts.some((script) => script.includes(publicUrl)));
    for (const value of forbidden)
      assert.ok(scripts.every((script) => !script.includes(value)));
    for (const value of forbidden) {
      assert.ok(!background.includes(value));
      assert.ok(!content.includes(value));
    }
  }

  await rebuild({});
  await checkOutput("http://localhost:3000");
  const originalDirectory = await stat(outputDirectory);
  const developmentToken = "current-development-token";
  await rebuild({
    VITE_STUDENT_SERVER_URL: "",
    VITE_DEV_LAUNCH_TOKEN: developmentToken,
    VITE_UNRELATED_SECRET: "must-not-be-bundled",
  });
  await checkOutput("http://localhost:3000", developmentToken, [
    "must-not-be-bundled",
  ]);
  await writeFile(resolve(outputDirectory, "stale.js"), "obsolete");
  await rebuild({});
  assert.ok(!existsSync(resolve(outputDirectory, "stale.js")));
  const rebuiltDirectory = await stat(outputDirectory);
  assert.equal(rebuiltDirectory.ino, originalDirectory.ino);
  assert.equal(rebuiltDirectory.dev, originalDirectory.dev);
  assert.deepEqual(await readdir(resolve(directory, ".output")), [
    "chrome-mv3",
  ]);
  await checkOutput("http://localhost:3000", developmentToken);

  const publicUrl = "https://first.trycloudflare.com";
  await rebuild({
    VITE_STUDENT_SERVER_URL: publicUrl,
    VITE_DEV_LAUNCH_TOKEN: developmentToken,
  });
  await checkOutput(publicUrl, "", [developmentToken]);
  await rebuild({});
  await checkOutput(publicUrl, "", [developmentToken]);

  const nextUrl = "https://second.trycloudflare.com";
  await rebuild({
    VITE_STUDENT_SERVER_URL: nextUrl,
    VITE_DEV_LAUNCH_TOKEN: "",
  });
  await checkOutput(nextUrl, "", [publicUrl, developmentToken]);

  await assert.rejects(
    rebuild({ VITE_STUDENT_SERVER_URL: "http://insecure.example.com" }),
    /Cloudflare Tunnel/,
  );
  await checkOutput(nextUrl, "", [publicUrl]);
  await rebuild({
    VITE_STUDENT_SERVER_URL: "",
    VITE_DEV_LAUNCH_TOKEN: "new-token",
  });
  await checkOutput("http://localhost:3000", "new-token", [nextUrl]);
});

test("a failed script build leaves the registered extension unchanged", async (context) => {
  const fixtureParent = resolve(extensionRoot, ".cache");
  await mkdir(fixtureParent, { recursive: true });
  const fixture = await mkdtemp(resolve(fixtureParent, "reload-test-"));
  context.after(() => rm(fixture, { recursive: true, force: true }));

  for (const name of [
    "build.mjs",
    "vite.config.mjs",
    "popup.html",
    "share.html",
    "instructor.html",
    "entrypoints",
    "public",
    "src",
  ]) {
    await cp(resolve(extensionRoot, name), resolve(fixture, name), {
      recursive: true,
    });
  }

  const { buildChromeExtension: buildFixture } = await import(
    pathToFileURL(resolve(fixture, "build.mjs")).href
  );
  const outputDirectory = resolve(fixture, ".output/chrome-mv3");
  const settingsPath = resolve(fixture, ".cache/chrome-build.json");
  const rebuild = (environment) =>
    buildFixture({ outputDirectory, settingsPath, environment });

  await rebuild({ VITE_STUDENT_SERVER_URL: "https://first.trycloudflare.com" });
  const readBundle = (file) => readFile(resolve(outputDirectory, file));
  const files = [
    "manifest.json",
    "popup.html",
    "background.js",
    "content-scripts/floating.js",
  ];
  const previousBundles = await Promise.all(files.map(readBundle));
  const previousSettings = await readFile(settingsPath);

  // 페이지 번들 생성 이후 콘텐츠 스크립트 빌드에서 실패하도록 구성한다.
  await writeFile(
    resolve(fixture, "entrypoints/floating.js"),
    "import './missing.js';",
  );
  await assert.rejects(
    rebuild({ VITE_STUDENT_SERVER_URL: "https://second.trycloudflare.com" }),
  );
  assert.deepEqual(await Promise.all(files.map(readBundle)), previousBundles);
  assert.deepEqual(await readFile(settingsPath), previousSettings);
  assert.deepEqual(await readdir(resolve(fixture, ".output")), ["chrome-mv3"]);
});
