const COLORS = { debug: 90, info: 36, warn: 33, error: 31 };
const SENSITIVE_MESSAGE_TOKEN =
  /(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|\b(?:sk-or-v1-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|tvly-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}))/gi;
const SENSITIVE_QUERY_PARAM =
  /([?&](?:api[-_]?key|access[-_]?token|access[-_]?code|token|key|password|secret|cookie|authorization)=)[^&#\s]+/gi;

function redactMessageSecrets(value) {
  return value
    .replace(SENSITIVE_MESSAGE_TOKEN, "[REDACTED]")
    .replace(SENSITIVE_QUERY_PARAM, "$1[REDACTED]");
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

function formatConsoleLine(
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

module.exports = { cleanMessage, formatConsoleLine, redactMessageSecrets };
