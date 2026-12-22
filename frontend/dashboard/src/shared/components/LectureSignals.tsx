import { Radio } from "lucide-react";
import type { StudentStatus } from "../types/dashboard";
import { levels } from "../levels";
import "../studentSupport.css";
export function LectureSignals({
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
