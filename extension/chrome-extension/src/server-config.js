import { PRODUCTION_SERVER_URL } from "./server-origins.js";
import { hostPermission } from "./protocol.js";

// Vite가 각 빌드에 고정 주소를 주입한다. 소스 단위 테스트의 기본값은 운영 주소다.
export const SERVER_URL =
  typeof __LCT_SERVER_URL__ === "string"
    ? __LCT_SERVER_URL__
    : PRODUCTION_SERVER_URL;

export async function authorizeStudentServer(
  permissions,
  serverUrl = SERVER_URL,
) {
  if (!(await permissions.request(hostPermission(serverUrl))))
    throw Error("서버 접근 권한이 필요합니다.");
}
