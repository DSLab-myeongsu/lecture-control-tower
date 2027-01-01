import type { ConnectionStatus } from "../../shared/hooks/useLiveDashboard";

export default function ServerConnection({
  status,
}: {
  status: ConnectionStatus;
}) {
  return (
    <div className={`server-connection ${status}`} role="status">
      {status === "connected"
        ? "서버 연결됨"
        : status === "connecting"
          ? "연결 중"
          : "재연결 중"}
    </div>
  );
}
