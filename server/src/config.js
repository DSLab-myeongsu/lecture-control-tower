import {
  DEFAULT_LECTURE_NAME,
  validLectureName,
} from "./repositories/lectureSettings.js";
import { requireAccessCode } from "./services/studentAuth.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const dataPath = (name) =>
  fileURLToPath(new URL(`../data/${name}`, import.meta.url));

// CLI 실행 시 다른 환경변수보다 서버 .env의 접속 코드만 우선 적용한다.
// .env 누락 시 상위 프로세스 환경변수 또는 과거 저장 코드로 대체하지 않는다.
export function loadServerConfig(
  env = process.env,
  envFile = new URL("../.env", import.meta.url),
) {
  let configuredCodes = {};
  try {
    configuredCodes = parseEnv(readFileSync(envFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return loadConfig(
    {
      HOST: "127.0.0.1",
      TUNNEL_PORT: "3001",
      DASHBOARD_TUNNEL_PORT: "3002",
      ...env,
      STUDENT_ACCESS_CODE: configuredCodes.STUDENT_ACCESS_CODE,
      DASHBOARD_ACCESS_CODE: configuredCodes.DASHBOARD_ACCESS_CODE,
      LECTURE_NAME: configuredCodes.LECTURE_NAME,
    },
    { unifiedRunStorage: true },
  );
}

export function loadConfig(
  env = process.env,
  { unifiedRunStorage = false } = {},
) {
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("Invalid PORT");
  const tlsEnabled = Boolean(env.TLS_CERT_FILE || env.TLS_KEY_FILE);
  const tlsPort = Number(env.TLS_PORT || 3443);
  if (tlsEnabled && (!env.TLS_CERT_FILE || !env.TLS_KEY_FILE))
    throw new Error("TLS_CERT_FILE and TLS_KEY_FILE must both be configured");
  if (
    tlsEnabled &&
    (!Number.isInteger(tlsPort) ||
      tlsPort < 1 ||
      tlsPort > 65535 ||
      tlsPort === port)
  )
    throw new Error("Invalid TLS_PORT (must differ from PORT)");
  const tunnelPort = Number(env.TUNNEL_PORT || 0);
  const tunnelEnabled = tunnelPort !== 0;
  const host = env.HOST || (tunnelEnabled ? "127.0.0.1" : "0.0.0.0");
  if (
    !Number.isInteger(tunnelPort) ||
    tunnelPort < 0 ||
    tunnelPort > 65535 ||
    (tunnelEnabled &&
      (tunnelPort === port || (tlsEnabled && tunnelPort === tlsPort)))
  )
    throw new Error(
      "Invalid TUNNEL_PORT (must differ from PORT and enabled TLS_PORT)",
    );
  if (tunnelEnabled && !["127.0.0.1", "::1", "localhost"].includes(host))
    throw new Error("Tunnel mode requires a loopback HOST");
  const dashboardTunnelPort = Number(env.DASHBOARD_TUNNEL_PORT || 0);
  const dashboardTunnelEnabled = dashboardTunnelPort !== 0;
  if (
    !Number.isInteger(dashboardTunnelPort) ||
    dashboardTunnelPort < 0 ||
    dashboardTunnelPort > 65535 ||
    (dashboardTunnelEnabled &&
      [port, tunnelPort, ...(tlsEnabled ? [tlsPort] : [])].includes(
        dashboardTunnelPort,
      ))
  )
    throw new Error(
      "Invalid DASHBOARD_TUNNEL_PORT (must differ from other ports)",
    );
  const studentAccessCode = requireAccessCode(env.STUDENT_ACCESS_CODE);
  const dashboardAccessCode = dashboardTunnelEnabled
    ? requireAccessCode(env.DASHBOARD_ACCESS_CODE, "DASHBOARD_ACCESS_CODE")
    : null;
  if (dashboardAccessCode === studentAccessCode)
    throw new Error(
      "DASHBOARD_ACCESS_CODE must differ from STUDENT_ACCESS_CODE",
    );
  // STUN 주소만 허용하며 TURN 자격 증명이나 외부 서버 운영은 요구하지 않는다.
  const stunUrls = [
    ...new Set(
      (env.STUN_URLS || "stun:stun.l.google.com:19302")
        .split(",")
        .map((url) => url.trim())
        .filter(Boolean),
    ),
  ];
  const validStunUrl = (url) => {
    const match =
      /^stuns?:(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::(\d{1,5}))?$/i.exec(url);
    return Boolean(
      match &&
      (match[1] === undefined ||
        (Number(match[1]) >= 1 && Number(match[1]) <= 65535)),
    );
  };
  if (
    !stunUrls.length ||
    stunUrls.length > 4 ||
    stunUrls.some((url) => !validStunUrl(url))
  )
    throw new Error("STUN_URLS must contain 1–4 STUN server URLs");
  const maxConcurrentUploads = Number(env.MAX_CONCURRENT_UPLOADS || 4);
  if (
    !Number.isInteger(maxConcurrentUploads) ||
    maxConcurrentUploads < 1 ||
    maxConcurrentUploads > 16
  )
    throw new Error("MAX_CONCURRENT_UPLOADS must be 1–16");
  const maxConcurrentCommits = Number(env.MAX_CONCURRENT_COMMITS || 2);
  if (
    !Number.isInteger(maxConcurrentCommits) ||
    maxConcurrentCommits < 1 ||
    maxConcurrentCommits > 4
  )
    throw new Error("MAX_CONCURRENT_COMMITS must be 1–4");
  const lectureName = env.LECTURE_NAME ?? DEFAULT_LECTURE_NAME;
  if (!validLectureName(lectureName))
    throw new Error(
      "Invalid LECTURE_NAME (1–100 characters; must be a valid folder name)",
    );
  const normalizedLectureName = lectureName.trim();
  return {
    // 기존 확장 프로그램 통신 필드는 유지하되 강의명 자체를 식별값으로 사용한다.
    lectureId: normalizedLectureName,
    lectureName: normalizedLectureName,
    unifiedRunStorage,
    dashboardTunnelPort,
    dashboardTunnelEnabled,
    dashboardAccessCode,
    studentAccessCode,
    resetSeatLayout: env.RESET_SEAT_LAYOUT === "1",
    stunUrls,
    maxConcurrentUploads,
    maxConcurrentCommits,
    allowExternalHttp: env.ALLOW_EXTERNAL_HTTP === "1",
    tunnelPort,
    tunnelEnabled,
    tlsPort,
    tlsOptions: tlsEnabled
      ? {
          cert: readFileSync(env.TLS_CERT_FILE),
          key: readFileSync(env.TLS_KEY_FILE),
          minVersion: "TLSv1.2",
        }
      : null,
    host,
    port,
    analysisSettingsFile:
      env.ANALYSIS_SETTINGS_FILE || dataPath("analysis-settings.json"),
    layoutFile: env.LAYOUT_FILE || dataPath("seat-layout.json"),
    telemetryRoot: env.TELEMETRY_ROOT || dataPath("student-telemetry"),
    historyFile: env.HISTORY_FILE || dataPath("help-requests.json"),
    activityLogFile: env.ACTIVITY_LOG_FILE || dataPath("activity-logs.json"),
    logLevel: env.LOG_LEVEL || "info",
  };
}
