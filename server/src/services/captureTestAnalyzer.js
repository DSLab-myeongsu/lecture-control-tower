import { readFileSync, writeFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { createErrorAnalyzer } from "./errorAnalysis.js";

// Keep the test credential out of the process environment and the dashboard.
export function createCaptureTestAnalyzer(
  file = new URL("../../.env.capture-test", import.meta.url),
  create = createErrorAnalyzer,
) {
  try {
    writeFileSync(
      file,
      "# OpenRouter key for local port 3100 only\nOPENROUTER_API_KEY=\n",
      {
        flag: "wx",
        mode: 0o600,
      },
    );
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }

  let previousKey;
  let analyzer;
  function current() {
    let apiKey = "";
    try {
      const values = parseEnv(
        readFileSync(file, "utf8").replace(/^\uFEFF/, ""),
      );
      apiKey = values.OPENROUTER_API_KEY?.trim() ?? "";
    } catch {
      // A removed or unreadable key disables new analyses. Never log file contents.
    }
    // Reuse pending cost approvals while the key stays the same.
    if (apiKey !== previousKey) {
      analyzer = create({
        apiKey,
        model: "openai/gpt-4o-mini",
        verificationModel: "openai/gpt-5-mini",
      });
      previousKey = apiKey;
    }
    return analyzer;
  }
  return {
    get configured() {
      return current().configured;
    },
    analyze(...args) {
      return current().analyze(...args);
    },
    cancelApproval(...args) {
      return current().cancelApproval(...args);
    },
  };
}
