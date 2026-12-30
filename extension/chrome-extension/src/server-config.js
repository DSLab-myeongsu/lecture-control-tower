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
  // 이미 부여된 서버 권한에는 추가 승인 요청이 필요 없다.
  const permission = hostPermission(serverUrl);
  if (await permissions.contains(permission)) return;
  if (!(await permissions.request(permission)))
    throw Error("서버 접근 권한이 필요합니다.");
}
