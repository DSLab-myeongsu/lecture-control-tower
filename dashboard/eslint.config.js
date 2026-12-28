import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";
import { defineConfig, globalIgnores } from "eslint/config";

export default defineConfig([
  globalIgnores(["dist"]),
  {
    files: ["**/*.{ts,tsx}"],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      globals: globals.browser,
    },
  },
  {
    files: ["vite.config.ts", "src/features/seminarAdmin/survey/views.ts"],
    languageOptions: {
      globals: globals.node,
    },
  },
  {
    // 터미널 제어 문자를 명시적으로 제거하는 유틸리티에만 적용한다.
    files: ["src/features/studentWork/utils/terminalOutput.ts"],
    rules: { "no-control-regex": "off" },
  },
]);
