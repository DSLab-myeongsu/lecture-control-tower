import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const manifest = JSON.parse(read("../public/manifest.json"));

test("Chrome extension exposes only testing and manual Vite build commands", () => {
  const packageConfig = JSON.parse(read("../package.json"));
  assert.ok(packageConfig.devDependencies.vite);
  assert.deepEqual(Object.keys(packageConfig.devDependencies), ["vite"]);
  assert.deepEqual(Object.keys(packageConfig.scripts).sort(), [
    "build",
    "test",
  ]);
  assert.equal(packageConfig.scripts.build, "node build.mjs");
  const rootPackage = JSON.parse(read("../../../package.json"));
  assert.equal(
    rootPackage.scripts.build,
    "npm --prefix extension/chrome-extension run build",
  );
  const startup = read("../../../scripts/start.mjs");
  assert.match(
    startup,
    /runCommand\(\s*\[npmCliPath, "run", "build"\],\s*"extension\/chrome-extension",\s*chromeBuildEnvironment/,
  );
  assert.doesNotMatch(
    startup,
    /LCT_CHROME_|resolveChromeDevelopmentPort|chrome-preview/,
  );
});

test("popup and background entrypoints retain the existing protocol", () => {
  assert.match(read("../popup.html"), /src="\.\/src\/popup.js"/);
  assert.match(
    read("../entrypoints/background.js"),
    /initializeBackground\(\)/,
  );
  assert.match(read("../src/background.js"), /getURL\("popup.html"\)/);
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.background, { service_worker: "background.js" });
  assert.deepEqual(manifest.permissions, ["storage", "alarms", "activeTab"]);
  assert.deepEqual(manifest.optional_host_permissions, [
    "<all_urls>",
    "https://*/*",
    "http://localhost/*",
    "http://127.0.0.1/*",
  ]);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_security_policy, undefined);
});

test("floating UI is injected only into top-level web documents", () => {
  assert.deepEqual(manifest.content_scripts, [
    {
      matches: ["http://*/*", "https://*/*"],
      all_frames: false,
      run_at: "document_idle",
      js: ["content-scripts/floating.js"],
    },
  ]);
  const contentScript = read("../entrypoints/floating.js");
  assert.match(contentScript, /if \(chrome\.runtime\?\.id\) return;/);
  assert.match(contentScript, /dispose\(\)/);
  assert.match(
    read("../src/floating.js"),
    /attachShadow\(\{ mode: "closed" \}\)/,
  );
  assert.deepEqual(manifest.web_accessible_resources, [
    {
      resources: ["popup.html", "assistant.webp"],
      matches: ["http://*/*", "https://*/*"],
    },
  ]);
});

test("the shared popup is accessible from the toolbar and keyboard shortcut", () => {
  assert.deepEqual(manifest.action, {
    default_title: "Application Name",
    default_popup: "popup.html",
  });
  assert.deepEqual(manifest.commands, {
    _execute_action: { suggested_key: { default: "Alt+Shift+L" } },
  });
  assert.match(
    read("../entrypoints/floating.js"),
    /chrome\.runtime\.getURL\("popup.html"\)/,
  );
  assert.match(
    read("../src/background.js"),
    /sender\.url !== chrome\.runtime\.getURL\("popup.html"\)/,
  );
});

test("join form uses configured server and does not offer reverse pairing", () => {
  const popup = read("../popup.html");
  assert.doesNotMatch(popup, /id="(?:server|pair|pairing)"/);
  assert.match(popup, /id="editor-ticket"/);
  assert.match(
    popup,
    /VS Code 실습 정보 공유 및 외부 AI 분석에 동의하지 않아도 조교\s+호출과\s+질의응답 기능을 이용할 수 있습니다\./,
  );
  assert.match(read("../src/background.js"), /serverUrl = STUDENT_SERVER_URL/);
});

test("editor launch stays deferred until the explicit connection action", () => {
  const startup = read("../../../scripts/start.mjs");
  assert.doesNotMatch(startup, /openDevelopmentWorkspace\(/);
  const background = read("../src/background.js");
  assert.match(background, /if \(type === "editor-ticket"\)/);
  assert.match(
    background,
    /developmentLaunchToken = import.meta.env\?\.VITE_DEV_LAUNCH_TOKEN/,
  );
  assert.doesNotMatch(background, /import\.meta\.env\?\.DEV/);
});
