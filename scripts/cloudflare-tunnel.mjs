import { waitForServiceReady } from "./service-readiness.mjs";
import { PRODUCTION_SERVER_URL } from "../extension/chrome-extension/src/server-origins.js";

// 관리 토큰이 있으면 Named Tunnel을 실행하며, 없으면 이미 실행 중인 커넥터를 사용한다.
export async function connectPublicTunnel({
  expectedRunId,
  tunnelToken,
  startService,
  isStopping = () => false,
  waitForReady = waitForServiceReady,
  environment = process.env,
}) {
  const token = tunnelToken?.trim();
  if (token) {
    // 고정 도메인이 이미 현재 서버로 연결되면 별도의 커넥터를 시작하지 않는다.
    try {
      await waitForReady(PRODUCTION_SERVER_URL, {
        expectedRunId,
        isStopping,
        maxAttempts: 2,
      });
      return;
    } catch (error) {
      if (isStopping()) throw error;
    }
    startService(["tunnel", "run"], ".", {
      executable: "cloudflared",
      label: "Cloudflare Tunnel",
      // 토큰이 명령행이나 시작 로그에 노출되지 않도록 환경변수로 전달한다.
      env: { ...environment, TUNNEL_TOKEN: token },
      quietOnShutdown: true,
    });
  }

  try {
    await waitForReady(PRODUCTION_SERVER_URL, { expectedRunId, isStopping });
  } catch (error) {
    if (isStopping()) throw error;
    throw new Error(
      `${error.message}\nCheck the Named Tunnel route (http://127.0.0.1:3000) and its connector, or CLOUDFLARE_TUNNEL_TOKEN in server/.env.`,
    );
  }
}
