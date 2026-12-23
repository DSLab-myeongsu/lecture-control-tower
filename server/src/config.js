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
  requireAccessCode(configuredCodes.STUDENT_ACCESS_CODE);
  requireAccessCode(
    configuredCodes.DASHBOARD_ACCESS_CODE,
    "DASHBOARD_ACCESS_CODE",
  );
  return loadConfig(
    {
      ...env,
      PORT: "3000",
      HOST: "127.0.0.1",
      ALLOW_EXTERNAL_HTTP: "0",
      TLS_CERT_FILE: "",
      TLS_KEY_FILE: "",
      STUDENT_ACCESS_CODE: configuredCodes.STUDENT_ACCESS_CODE,
      DASHBOARD_ACCESS_CODE: configuredCodes.DASHBOARD_ACCESS_CODE,
      INSTRUCTOR_ACCESS_CODE: configuredCodes.INSTRUCTOR_ACCESS_CODE,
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
  if (tlsEnabled && (!env.TLS_CERT_FILE || !env.TLS_KEY_FILE))
    throw new Error("TLS_CERT_FILE and TLS_KEY_FILE must both be configured");
  const host = env.HOST || "127.0.0.1";
  const studentAccessCode = requireAccessCode(env.STUDENT_ACCESS_CODE);
  const dashboardAccessCode =
    env.DASHBOARD_ACCESS_CODE == null
      ? null
      : requireAccessCode(env.DASHBOARD_ACCESS_CODE, "DASHBOARD_ACCESS_CODE");
  if (dashboardAccessCode === studentAccessCode)
    throw new Error(
      "DASHBOARD_ACCESS_CODE must differ from STUDENT_ACCESS_CODE",
    );
  const instructorAccessCode = env.INSTRUCTOR_ACCESS_CODE || null;
  if (instructorAccessCode !== null) {
    requireAccessCode(instructorAccessCode, "INSTRUCTOR_ACCESS_CODE");
    if ([studentAccessCode, dashboardAccessCode].includes(instructorAccessCode))
      throw new Error(
        "INSTRUCTOR_ACCESS_CODE must differ from other access codes",
      );
  }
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
    dashboardAccessCode,
    instructorAccessCode,
    studentAccessCode,
    surveyDatabase: env.SURVEY_DATABASE || undefined,
    resetSeatLayout: env.RESET_SEAT_LAYOUT === "1",
    stunUrls,
    maxConcurrentUploads,
    maxConcurrentCommits,
    allowExternalHttp: env.ALLOW_EXTERNAL_HTTP === "1",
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
