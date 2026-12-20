import { ChartNoAxesCombined, Sparkles } from "lucide-react";
export default function LectureAnalysisPage() {
  return (
    <div className="lct-dashboard-page">
      <header className="lct-page-heading">
        <div className="lct-page-title">
          <span className="lct-page-icon">
            <ChartNoAxesCombined size={23} aria-hidden="true" />
          </span>
          <div>
            <h2>강의 분석</h2>
            <p>실습 기록을 활용한 강의 개선 인사이트</p>
          </div>
        </div>
      </header>
      <section className="lct-card lct-analysis-coming-soon">
        <span className="lct-analysis-illustration">
          <Sparkles size={30} aria-hidden="true" />
        </span>
        <span className="lct-demo">구현 예정</span>
        <h3>강의 분석 기능 준비 중</h3>
        <p>
          AI 기반 조교 호출 사유 및 오류 발생 유형 분석을 통한 강의 개선 방향
          제시 기능이 추후 제공될 예정입니다.
        </p>
      </section>
    </div>
  );
}
