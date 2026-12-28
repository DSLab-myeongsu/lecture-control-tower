import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const panelPath = fileURLToPath(
  new URL(
    "../../src/features/seating/components/ScreenSharePanel.tsx",
    import.meta.url,
  ),
);

test("ScreenSharePanel relay fallback captures shareId in scope before calling startRelayPoll", () => {
  const source = readFileSync(panelPath, "utf8");
  const fallbackIndex = source.indexOf("if (attempts >= 3)");
  assert.ok(fallbackIndex > 0, "P2P failure fallback branch must exist");
  const fallbackBlock = source.slice(fallbackIndex, fallbackIndex + 1100);
  assert.ok(
    fallbackBlock.includes("const failedShareId = shareId;"),
    "fallback branch should capture shareId in a local constant",
  );
  assert.ok(
    fallbackBlock.includes("shareId === failedShareId"),
    "finally callback should compare against captured failedShareId",
  );
  assert.ok(
    !fallbackBlock.includes("activeShareId"),
    "fallback branch must not reference out-of-scope activeShareId",
  );
});
