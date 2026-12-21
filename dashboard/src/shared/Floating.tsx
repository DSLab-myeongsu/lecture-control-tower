import { useRef, useState } from "react";
import { Image as Picture, Radio, X } from "lucide-react";
import type { StudentStatus } from "./types/dashboard";
import { dashboardMutation } from "./dashboardEvents";
import "./floating.css";
import { levels } from "./levels";

export function Signals({
  students,
}: {
  students: Record<string, StudentStatus>;
}) {
  const live = Object.values(students).filter((s) => s.isConnected);
  const count = live.filter((s) => s.signal).length;
  return (
    <section className="lct-card feedback-bar" aria-label="실시간 수업 신호">
      <strong>
        <Radio size={17} aria-hidden />
        수업 신호
      </strong>
      {Object.entries(levels).map(([id, label]) => (
        <span className={"feedback-item " + id} key={id}>
          <i />
          {label}
          <b>{live.filter((s) => s.signal === id).length}명</b>
        </span>
      ))}
      <span className="feedback-total">
        <progress
          max={live.length || 1}
          value={count}
          aria-label="수업 신호 응답률"
        />
        <span>
          {count}명 응답 · 접속 {live.length}명
        </span>
      </span>
    </section>
  );
}

export function Attachment({ id }: { id: string }) {
  const box = useRef<HTMLDialogElement>(null);
  const [image, setImage] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  async function open() {
    setLoading(true);
    setError("");
    try {
      const { status, data } = await dashboardMutation<{ image: string }>(
        "attachment",
        { id },
      );
      if (status !== 200) throw Error(data.error || "화면을 열 수 없어요.");
      setImage(data.image);
      box.current?.showModal();
    } catch (e) {
      setError(e instanceof Error ? e.message : "화면을 열 수 없어요.");
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="floating-attachment">
      <button disabled={loading} type="button" onClick={() => void open()}>
        <Picture size={16} />
        {loading ? "불러오는 중" : "첨부 화면 보기"}
      </button>
      {error && <small role="alert">{error}</small>}
      <dialog ref={box} aria-label="첨부 화면" onClose={() => setImage("")}>
        <header>
          <strong>수강생 첨부 화면</strong>
          <button onClick={() => box.current?.close()}>
            <X size={18} />
            닫기
          </button>
        </header>
        {image && <img src={image} alt="수강생이 보낸 전체 화면" />}
      </dialog>
    </div>
  );
}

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
