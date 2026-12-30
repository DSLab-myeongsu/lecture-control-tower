import hljs from "highlight.js/lib/core";
import python from "highlight.js/lib/languages/python";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import json from "highlight.js/lib/languages/json";
import xml from "highlight.js/lib/languages/xml";
import css from "highlight.js/lib/languages/css";
import bash from "highlight.js/lib/languages/bash";
import powershell from "highlight.js/lib/languages/powershell";
import sql from "highlight.js/lib/languages/sql";
import java from "highlight.js/lib/languages/java";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import go from "highlight.js/lib/languages/go";
import rust from "highlight.js/lib/languages/rust";
import ruby from "highlight.js/lib/languages/ruby";
import php from "highlight.js/lib/languages/php";
import yaml from "highlight.js/lib/languages/yaml";
import ini from "highlight.js/lib/languages/ini";
import markdown from "highlight.js/lib/languages/markdown";
import kotlin from "highlight.js/lib/languages/kotlin";
import swift from "highlight.js/lib/languages/swift";
import scala from "highlight.js/lib/languages/scala";
import r from "highlight.js/lib/languages/r";

for (const [name, grammar] of Object.entries({
  python,
  javascript,
  typescript,
  json,
  xml,
  css,
  bash,
  powershell,
  sql,
  java,
  cpp,
  csharp,
  go,
  rust,
  ruby,
  php,
  yaml,
  ini,
  markdown,
  kotlin,
  swift,
  scala,
  r,
}))
  hljs.registerLanguage(name, grammar);

const fileLanguages: Record<string, string> = {
  py: "python",
  pyi: "python",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  tsx: "typescript",
  html: "xml",
  htm: "xml",
  xml: "xml",
  vue: "xml",
  svelte: "xml",
  css: "css",
  json: "json",
  sh: "bash",
  bash: "bash",
  ps1: "powershell",
  sql: "sql",
  java: "java",
  c: "cpp",
  h: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  go: "go",
  rs: "rust",
  rb: "ruby",
  php: "php",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  cfg: "ini",
  md: "markdown",
  kt: "kotlin",
  swift: "swift",
  scala: "scala",
  r: "r",
};

export function languageForFile(file: string | null | undefined) {
  return fileLanguages[file?.split(".").pop()?.toLowerCase() ?? ""] ?? "";
}

export interface CodeToken {
  text: string;
  className?: string;
}
const plainLines = (source: string): CodeToken[][] =>
  source.split("\n").map((text) => [{ text }]);
const entities: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
  "&#39;": "'",
};

// 전체 소스를 토큰화하여 여러 줄 문자열·주석의 문맥을 유지한다.
// HTML을 DOM에 삽입하지 않고 React 텍스트와 토큰 클래스만 전달한다.
export function highlightCodeLines(
  source: string,
  language: string,
): CodeToken[][] {
  const normalized = language.toLowerCase();
  if (!hljs.getLanguage(normalized) || source.length > 500_000)
    return plainLines(source);
  try {
    const value = hljs.highlight(source, {
      language: normalized,
      ignoreIllegals: true,
    }).value;
    const lines: CodeToken[][] = [[]];
    const classes: string[] = [];
    for (const match of value.matchAll(
      /<span class="([\w -]+)">|<\/span>|[^<]+/g,
    )) {
      if (match[1]) {
        classes.push(match[1]);
        continue;
      }
      if (match[0] === "</span>") {
        classes.pop();
        continue;
      }
      const fragments = match[0]
        .replace(/&(?:amp|lt|gt|quot|#x27|#39);/g, (entity) => entities[entity])
        .split("\n");
      for (let index = 0; index < fragments.length; index++) {
        if (index > 0) lines.push([]);
        if (fragments[index])
          lines[lines.length - 1].push({
            text: fragments[index],
            className: classes.join(" ") || undefined,
          });
      }
    }
    // 토큰화 결과가 원문과 완전히 일치하지 않으면 원문 그대로 표시한다.
    if (
      lines.map((line) => line.map(({ text }) => text).join("")).join("\n") !==
      source
    )
      return plainLines(source);
    return lines;
  } catch {
    return plainLines(source);
  }
}
