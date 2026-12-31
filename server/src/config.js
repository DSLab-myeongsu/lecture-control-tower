import {
  DEFAULT_LECTURE_NAME,
  validLectureName,
} from "./repositories/lectureSettings.js";
import { requireAccessCode } from "./services/studentAuth.js";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { LOG_LEVELS, isVerbose } from "../../shared/console-logger.mjs";
import { reportPort as parseReportPort } from "./http/reports.js";
import { parseHandoutCacheMaxBytes } from "./http/handouts.js";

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
  const maxConcurrentUploads = Number(env.MAX_CONCURRENT_UPLOADS || 16);
  if (
    !Number.isInteger(maxConcurrentUploads) ||
    maxConcurrentUploads < 1 ||
    maxConcurrentUploads > 64
  )
    throw new Error("MAX_CONCURRENT_UPLOADS must be 1–64");
  const maxConcurrentCommits = Number(env.MAX_CONCURRENT_COMMITS || 4);
  if (
    !Number.isInteger(maxConcurrentCommits) ||
    maxConcurrentCommits < 1 ||
    maxConcurrentCommits > 8
  )
    throw new Error("MAX_CONCURRENT_COMMITS must be 1–8");
  const maxConcurrentAnalyses = Number(env.MAX_CONCURRENT_ANALYSES || 2);
  if (
    !Number.isInteger(maxConcurrentAnalyses) ||
    maxConcurrentAnalyses < 1 ||
    maxConcurrentAnalyses > 16
  )
    throw new Error("MAX_CONCURRENT_ANALYSES must be 1–16");
  const lectureName = env.LECTURE_NAME ?? DEFAULT_LECTURE_NAME;
  if (!validLectureName(lectureName))
    throw new Error(
      "Invalid LECTURE_NAME (1–100 characters; must be a valid folder name)",
    );
  const normalizedLectureName = lectureName.trim();
  const runtimeLogMaxBytes =
    env.LOG_MAX_BYTES === undefined || env.LOG_MAX_BYTES === ""
      ? 10 * 1024 * 1024
      : Number(env.LOG_MAX_BYTES);
  if (!Number.isSafeInteger(runtimeLogMaxBytes) || runtimeLogMaxBytes < 1024)
    throw new Error("LOG_MAX_BYTES must be an integer >= 1024");
  const runtimeLogMaxArchives =
    env.LOG_MAX_ARCHIVES === undefined || env.LOG_MAX_ARCHIVES === ""
      ? 10
      : Number(env.LOG_MAX_ARCHIVES);
  if (!Number.isSafeInteger(runtimeLogMaxArchives) || runtimeLogMaxArchives < 0)
    throw new Error("LOG_MAX_ARCHIVES must be a non-negative integer");
  const runLogRetentionDays =
    env.RUN_LOG_RETENTION_DAYS === undefined ||
    env.RUN_LOG_RETENTION_DAYS === ""
      ? 14
      : Number(env.RUN_LOG_RETENTION_DAYS);
  if (!Number.isSafeInteger(runLogRetentionDays) || runLogRetentionDays < 1)
    throw new Error("RUN_LOG_RETENTION_DAYS must be an integer >= 1");
  const reportPort = parseReportPort(env);
  const handoutCacheMaxBytes = parseHandoutCacheMaxBytes(env);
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
    maxConcurrentAnalyses,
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
    logLevel: (() => {
      const configured = String(env.LOG_LEVEL || "info")
        .trim()
        .toLowerCase();
      if (!Object.hasOwn(LOG_LEVELS, configured))
        throw new Error("LOG_LEVEL must be debug, info, warn or error");
      return isVerbose(env) ? "debug" : configured;
    })(),
    runtimeLogLevel: (() => {
      const configured = String(env.FILE_LOG_LEVEL || env.LOG_LEVEL || "info")
        .trim()
        .toLowerCase();
      if (!Object.hasOwn(LOG_LEVELS, configured))
        throw new Error("FILE_LOG_LEVEL must be debug, info, warn or error");
      return configured;
    })(),
    runtimeLogMaxBytes,
    runtimeLogMaxArchives,
    runLogRetentionDays,
    instructorExtensionIds: String(env.INSTRUCTOR_EXTENSION_IDS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => /^[a-p]{32}$/.test(value)),
    requireInstructorAllowlist: env.REQUIRE_INSTRUCTOR_ALLOWLIST === "1",
    reportPort,
    handoutCacheMaxBytes,
  };
}
