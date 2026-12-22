// 개발 환경은 로컬 주소, 운영 빌드는 실행 스크립트가 발급받은 HTTPS 주소를 사용한다.
export function resolveStudentServer(tunnelUrl) {
  if (!tunnelUrl) return "http://localhost:3000";
  if (
    typeof tunnelUrl !== "string" ||
    !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/.test(
      tunnelUrl,
    ) ||
    new URL(tunnelUrl).origin !== tunnelUrl
  )
    throw Error("Cloudflare Tunnel 서버 주소가 올바르지 않습니다.");
  return tunnelUrl;
}

export const STUDENT_SERVER_URL = resolveStudentServer(
  import.meta.env?.VITE_STUDENT_SERVER_URL,
);
