import { hostPermission } from "./protocol.js";

export const PRODUCTION_SERVER_URL = "https://dslab-teaching-assistant.com";
export const LOCAL_SERVER_URL = "http://localhost:3000";
export const ENVIRONMENT_KEY = "lectureEnvironment";

export function isEnvironment(environment) {
  return environment === "production" || environment === "development";
}

export function resolveStudentServer(environment = "production") {
  if (!isEnvironment(environment))
    throw Error("접속 환경이 올바르지 않습니다.");
  return environment === "development"
    ? LOCAL_SERVER_URL
    : PRODUCTION_SERVER_URL;
}

export async function readEnvironment(storage = chrome.storage.local) {
  const { [ENVIRONMENT_KEY]: environment } = await storage.get(ENVIRONMENT_KEY);
  return isEnvironment(environment) ? environment : "production";
}

// 운영 저장 키는 기존 설치와 호환하고 개발 데이터는 독립된 키에 보관한다.
export function environmentStorage(area, environment) {
  const keyFor = (key) =>
    environment === "development" ? "development:" + key : key;
  return {
    async get(key) {
      const value = await area.get(keyFor(key));
      return { [key]: value[keyFor(key)] };
    },
    set(values) {
      return area.set(
        Object.fromEntries(
          Object.entries(values).map(([key, value]) => [keyFor(key), value]),
        ),
      );
    },
    remove(keys) {
      return area.remove([keys].flat().map(keyFor));
    },
  };
}

export async function authorizeStudentServer(
  permissions,
  environment = "production",
) {
  const permission = hostPermission(resolveStudentServer(environment));
  if (!(await permissions.request(permission)))
    throw Error("서버 접근 권한이 필요합니다.");
}
