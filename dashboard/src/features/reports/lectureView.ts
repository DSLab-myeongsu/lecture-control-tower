import type { LectureState } from "./reportsApi";

// 강의 상태별 색상과 이름
export const LECTURE_STATES: Record<
  LectureState,
  [tone: string, text: string]
> = {
  empty: ["cancelled", "등록 전"],
  registered: ["completed", "등록됨"],
  running: ["in_progress", "진행 중"],
  ready: ["pending", "승인 대기"],
  confirm: ["pending", "확인 필요"],
  stopped: ["cancelled", "멈춤"],
};
