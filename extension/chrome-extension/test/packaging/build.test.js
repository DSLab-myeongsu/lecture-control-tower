import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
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
import {
  developmentExtensionOutput,
  extensionOutput,
  extensionRoot,
} from "../../vite.config.mjs";

test("unpacked output uses the existing Chrome load path", () => {
  assert.equal(extensionOutput, resolve(extensionRoot, ".output/chrome-mv3"));
  assert.equal(
    developmentExtensionOutput,
    resolve(extensionRoot, ".output/development/chrome-mv3"),
  );
});

test("Vite creates complete MV3 bundles with a fixed server for each build", async (context) => {
  const directory = await mkdtemp(resolve(tmpdir(), "lct-chrome-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const outputDirectory = resolve(directory, ".output/chrome-mv3");
  const rebuild = (options = {}) =>
    buildChromeExtension({ outputDirectory, ...options });
  const read = (file) => readFile(resolve(outputDirectory, file), "utf8");

  async function checkOutput(
    publicUrl,
    forbidden = [],
    directory = outputDirectory,
  ) {
    const read = (file) => readFile(resolve(directory, file), "utf8");
    const manifest = JSON.parse(await read("manifest.json"));
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.options_ui, undefined);
    assert.equal(manifest.options_page, undefined);
    assert.ok(!existsSync(resolve(directory, "options.html")));
    assert.doesNotMatch(manifest.name, /\(Dev\)$/);
    const configured = new URL(publicUrl);
    assert.deepEqual(manifest.optional_host_permissions, ["<all_urls>"]);
    assert.deepEqual(manifest.host_permissions, [
      configured.protocol + "//" + configured.hostname + "/*",
    ]);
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
      assert.ok(existsSync(resolve(directory, file)), file);
    }

    const background = await read(manifest.background.service_worker);
    const content = await read(manifest.content_scripts[0].js[0]);
    // Chrome의 일반 스크립트로 실행할 수 있는 독립 번들인지 검증한다.
    for (const script of [background, content]) {
      assert.doesNotThrow(() => new Script(script));
      assert.doesNotMatch(script, /import\.meta|@vite\/client|eval\(/);
    }
    assert.ok(background.includes(publicUrl));
    assert.doesNotMatch(
      background,
      /lctSetEnvironment|lectureEnvironment|select-environment/,
    );
    assert.ok(
      !background.includes(
        publicUrl.startsWith("https:")
          ? "http://127.0.0.1:3000"
          : "https://dslab-teaching-assistant.com",
      ),
    );
    const marker = JSON.parse(await read("build-id.json"));
    assert.ok(background.includes(marker.id));
    assert.ok(content.includes("popup.html"));
    assert.ok(content.includes("assistant.webp"));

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
        assert.ok(existsSync(resolve(directory, asset)), asset);
        if (!asset.endsWith(".js")) continue;
        const javascript = await read(asset);
        assert.doesNotMatch(
          javascript,
          /import\.meta\.env|@vite\/client|eval\(/,
        );
        for (const value of forbidden) assert.ok(!javascript.includes(value));
      }
    }
    // 여러 페이지가 서버 설정 모듈을 공유하면 Vite가 공통 청크로 분리한다.
    const scripts = await Promise.all(
      (await readdir(resolve(directory, "assets")))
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

  const productionUrl = "https://dslab-teaching-assistant.com";
  const developmentToken = "obsolete-development-token";
  await rebuild();
  await checkOutput(productionUrl, [developmentToken, "trycloudflare.com"]);
  const originalDirectory = await stat(outputDirectory);
  const originalBackground = await read("background.js");
  const originalBackgroundStat = await stat(
    resolve(outputDirectory, "background.js"),
  );

  // 이전 실행의 빌드 토큰을 환경에 남겨도 번들에 포함하지 않는다.
  const previousToken = process.env.VITE_DEV_LAUNCH_TOKEN;
  process.env.VITE_DEV_LAUNCH_TOKEN = developmentToken;
  try {
    await rebuild();
  } finally {
    if (previousToken === undefined) delete process.env.VITE_DEV_LAUNCH_TOKEN;
    else process.env.VITE_DEV_LAUNCH_TOKEN = previousToken;
  }
  assert.equal(await read("background.js"), originalBackground);
  assert.equal(
    (await stat(resolve(outputDirectory, "background.js"))).mtimeMs,
    originalBackgroundStat.mtimeMs,
  );
  await checkOutput(productionUrl, [developmentToken, "trycloudflare.com"]);

  await writeFile(resolve(outputDirectory, "stale.js"), "obsolete");
  await writeFile(resolve(outputDirectory, "options.html"), "obsolete");

  await rebuild();
  assert.ok(!existsSync(resolve(outputDirectory, "stale.js")));
  const rebuiltDirectory = await stat(outputDirectory);
  assert.equal(rebuiltDirectory.ino, originalDirectory.ino);
  assert.equal(rebuiltDirectory.dev, originalDirectory.dev);
  assert.deepEqual((await readdir(resolve(directory, ".output"))).sort(), [
    "chrome-mv3",
  ]);
  await checkOutput(productionUrl, [developmentToken, "trycloudflare.com"]);
  assert.equal(await read("background.js"), originalBackground);
});

test("a failed script build leaves the registered extension unchanged", async (context) => {
  const fixtureParent = resolve(extensionRoot, ".cache");
  await mkdir(fixtureParent, { recursive: true });
  const fixtureRoot = await mkdtemp(resolve(fixtureParent, "reload-test-"));
  context.after(() => rm(fixtureRoot, { recursive: true, force: true }));
  // 공통 모듈의 상대 경로까지 실제 프로젝트 구조와 동일하게 재현한다.
  const fixture = resolve(fixtureRoot, "extension/chrome-extension");
  await mkdir(fixture, { recursive: true });
  await cp(
    resolve(extensionRoot, "../../shared"),
    resolve(fixtureRoot, "shared"),
    { recursive: true },
  );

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
  const rebuild = (options = {}) =>
    buildFixture({ outputDirectory, ...options });

  await rebuild();
  const readBundle = (file) => readFile(resolve(outputDirectory, file));
  const files = [
    "manifest.json",
    "popup.html",
    "background.js",
    "content-scripts/floating.js",
  ];
  const previousBundles = await Promise.all(files.map(readBundle));

  // 실제 개발 CLI가 운영 로드 폴더를 건드리지 않고 별도 번들을 만드는지 확인한다.
  const development = spawnSync(process.execPath, ["build.mjs", "--dev"], {
    cwd: fixture,
    env: { ...process.env, NODE_ENV: "production" },
    encoding: "utf8",
  });
  assert.equal(development.status, 0, development.stderr);
  const developmentDirectory = resolve(
    fixture,
    ".output/development/chrome-mv3",
  );
  assert.ok(existsSync(resolve(developmentDirectory, "background.js.map")));
  assert.deepEqual(await Promise.all(files.map(readBundle)), previousBundles);
  const developmentBackground = await readFile(
    resolve(developmentDirectory, "background.js"),
    "utf8",
  );
  assert.ok(developmentBackground.includes("http://127.0.0.1:3000"));
  assert.ok(
    !developmentBackground.includes("https://dslab-teaching-assistant.com"),
  );

  const production = spawnSync(process.execPath, ["build.mjs"], {
    cwd: fixture,
    env: { ...process.env, NODE_ENV: "development" },
    encoding: "utf8",
  });
  assert.equal(production.status, 0, production.stderr);
  assert.ok(!existsSync(resolve(outputDirectory, "background.js.map")));
  assert.deepEqual(
    await readFile(resolve(developmentDirectory, "background.js"), "utf8"),
    developmentBackground,
  );

  // 페이지 번들 생성 이후 콘텐츠 스크립트 빌드에서 실패하도록 구성한다.
  await writeFile(
    resolve(fixture, "entrypoints/floating.js"),
    "import './missing.js';",
  );
  await assert.rejects(rebuild());
  assert.deepEqual(await Promise.all(files.map(readBundle)), previousBundles);
  assert.deepEqual((await readdir(resolve(fixture, ".output"))).sort(), [
    "chrome-mv3",
    "development",
  ]);
});
