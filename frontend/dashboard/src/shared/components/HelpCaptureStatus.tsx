import type { StudentStatus } from "../types/dashboard";
import "../studentSupport.css";
export function HelpCaptureStatus({
  student,
  requestId,
}: {
  student?: StudentStatus;
  requestId: string;
}) {
  const capture = student?.helpCapture;
  if (!capture || student.activeHelpRequestId !== requestId) return null;
  return (
    <span className={"help-capture " + capture.status} role="status">
      {capture.status === "received"
        ? "VS Code 자료 수신 · " +
          new Date(capture.capturedAt).toLocaleTimeString("ko-KR")
        : capture.status === "pending"
          ? "VS Code 실습 정보 수집 중"
          : "VS Code 자료 미수신 · 호출은 접수됐어요"}
    </span>
  );
}
