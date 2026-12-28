import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export const LOG_LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const COLORS = { debug: 90, info: 36, warn: 33, error: 31 };
const SETTINGS = [
  "LOG_LEVEL",
  "LOG_FORMAT",
  "LOG_VERBOSE",
  "LOG_COLOR",
  "FILE_LOG_LEVEL",
  "LOG_MAX_BYTES",
  "LOG_MAX_ARCHIVES",
];
const SENSITIVE_FIELD_KEY =
  /(?:token|secret|password|authorization|cookie|api[-_]?key|access[-_]?code)/i;
const SENSITIVE_MESSAGE_TOKEN =
  /(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|\b(?:sk-or-v1-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|tvly-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}))/gi;
const SENSITIVE_QUERY_PARAM =
  /([?&](?:api[-_]?key|access[-_]?token|access[-_]?code|token|key|password|secret|cookie|authorization)=)[^&#\s]+/gi;

function sanitizeValue(value, ancestors = new Set()) {
  if (typeof value === "string") return redactMessageSecrets(value);
  if (!value || typeof value !== "object") return value;
  if (value instanceof Date) return value;
  if (ancestors.has(value)) return "[Circular]";
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, ancestors));
    }
    const result = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = SENSITIVE_FIELD_KEY.test(key)
        ? "[REDACTED]"
        : sanitizeValue(entry, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function sanitizeJsonFields(fields) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return {};
  return sanitizeValue(fields);
}

export function redactMessageSecrets(value) {
  return value
    .replace(SENSITIVE_MESSAGE_TOKEN, "[REDACTED]")
    .replace(SENSITIVE_QUERY_PARAM, "$1[REDACTED]");
}

// 실행 스크립트에는 서버 .env의 로그 설정만 전달한다. 셸 설정이 우선한다.
export function loadConsoleEnvironment(envFile, environment = process.env) {
  if (!existsSync(envFile)) return;
  const settings = parseEnv(readFileSync(envFile, "utf8"));
  for (const key of SETTINGS) {
    if (environment[key] === undefined && settings[key] !== undefined)
      environment[key] = settings[key];
  }
}

export function isVerbose(environment = process.env) {
  return /^(1|true|yes)$/i.test(environment.LOG_VERBOSE ?? "");
}

export function isJsonFormat(environment = process.env) {
  return (
    String(environment.LOG_FORMAT ?? "")
      .trim()
      .toLowerCase() === "json"
  );
}

export function resolveLogLevel(environment = process.env) {
  const normalized = String(environment.LOG_LEVEL ?? "")
    .trim()
    .toLowerCase();
  return Object.hasOwn(LOG_LEVELS, normalized) ? normalized : "info";
}

export function useColor(stream, environment = process.env) {
  const setting = String(environment.LOG_COLOR ?? "")
    .trim()
    .toLowerCase();
  if (setting === "never" || "NO_COLOR" in environment) return false;
  if (setting === "always") return true;
  return Boolean(
    stream.isTTY && !environment.CI && environment.TERM !== "dumb",
  );
}

function cleanMessage(value) {
  // 외부 입력이 로그 줄을 위조하거나 터미널 제어 명령을 실행하지 못하게 하고 민감 토큰을 마스킹한다.
  return redactMessageSecrets(
    String(value ?? "")
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\r\n/g, "\n")
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ")
      .replace(/\t/g, " "),
  );
}

export function formatConsoleLine(
  { timestamp = new Date(), level = "info", module, message },
  { color = false } = {},
) {
  const date = new Date(timestamp);
  const pad = (value) => String(value).padStart(2, "0");
  const time = Number.isNaN(date.getTime())
    ? "----/--/-- --:--:--"
    : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const label = level.toUpperCase().padEnd(5);
  const coloredLabel = color
    ? `\x1b[${COLORS[level] ?? 36}m${label}\x1b[0m`
    : label;
  return `${time}  ${coloredLabel}  ${cleanMessage(module).replace(/\n/g, " ").padEnd(12)}  ${cleanMessage(message).replace(/\n/g, " ")}`;
}

export function createConsoleLogger(
  module,
  {
    environment = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
  } = {},
) {
  function log(level, message, fields = {}) {
    const threshold = isVerbose(environment)
      ? LOG_LEVELS.debug
      : LOG_LEVELS[resolveLogLevel(environment)];
    if (LOG_LEVELS[level] < threshold) return;
    const stream = level === "warn" || level === "error" ? stderr : stdout;
    const jsonMode = isJsonFormat(environment);
    const sanitizedFields =
      fields && typeof fields === "object" && Object.keys(fields).length > 0
        ? sanitizeJsonFields(fields)
        : null;
    const fieldSuffix =
      !jsonMode && sanitizedFields
        ? " " +
          Object.entries(sanitizedFields)
            .map(
              ([key, value]) =>
                `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`,
            )
            .join(" ")
        : "";
    const color = jsonMode ? false : useColor(stream, environment);
    for (const line of cleanMessage(message).split("\n")) {
      if (!line.trim()) continue;
      const timestamp = new Date().toISOString();
      if (jsonMode) {
        const entry = {
          ...(sanitizedFields ?? {}),
          timestamp,
          level,
          module,
          message: line,
        };
        stream.write(JSON.stringify(entry) + "\n");
      } else {
        stream.write(
          formatConsoleLine(
            { timestamp, level, module, message: line + fieldSuffix },
            { color },
          ) + "\n",
        );
      }
    }
  }
  return Object.fromEntries(
    Object.keys(LOG_LEVELS).map((level) => [
      level,
      (message, fields) => log(level, message, fields),
    ]),
  );
}
