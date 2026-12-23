import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const manifest = JSON.parse(read("../../public/manifest.json"));

test("MV3 manifest keeps the approved Chrome permissions and toolbar entry", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.background, { service_worker: "background.js" });
  assert.deepEqual(manifest.permissions, ["storage", "alarms", "activeTab", "notifications"]);
  assert.deepEqual(manifest.optional_host_permissions, [
    "<all_urls>",
    "https://*/*",
    "http://localhost/*",
    "http://127.0.0.1/*",
  ]);
  assert.equal(manifest.host_permissions, undefined);
  assert.equal(manifest.content_security_policy, undefined);
  assert.deepEqual(manifest.action, {
    default_title: "Application Name",
    default_popup: "popup.html",
  });
  assert.deepEqual(manifest.commands, {
    _execute_action: { suggested_key: { default: "Alt+Shift+L" } },
  });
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
  const contentScript = read("../../entrypoints/floating.js");
  assert.match(contentScript, /if \(chrome\.runtime\?\.id\) return;/);
  assert.match(contentScript, /dispose\(\)/);
  assert.match(
    read("../../src/floating.js"),
    /attachShadow\(\{ mode: "closed" \}\)/,
  );
  assert.deepEqual(manifest.web_accessible_resources, [
    {
      resources: ["popup.html", "assistant.webp"],
      matches: ["http://*/*", "https://*/*"],
    },
  ]);
});

test("join form uses configured server and does not offer reverse pairing", () => {
  const popup = read("../../popup.html");
  assert.doesNotMatch(popup, /id="(?:server|pair|pairing)"/);
  assert.match(popup, /id="editor-ticket"/);
  assert.match(
    read("../../src/background.js"),
    /serverUrl = STUDENT_SERVER_URL/,
  );
});

test("editor launch stays deferred until the explicit connection action", () => {
  const startup = read("../../../../scripts/start.mjs");
  assert.doesNotMatch(startup, /openDevelopmentWorkspace\(/);
});
