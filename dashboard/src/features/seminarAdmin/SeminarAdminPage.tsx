import { ExternalLink, ShieldCheck } from "lucide-react";
import "./seminarAdmin.css";

const adminUrl = "/survey-admin/admin";

export default function SeminarAdminPage() {
  return (
    <section
      className="lct-dashboard-page lct-seminar-admin"
      aria-labelledby="seminar-admin-title"
    >
      <header className="lct-page-heading">
        <div className="lct-page-title">
          <span className="lct-page-icon">
            <ShieldCheck size={23} aria-hidden="true" />
          </span>
          <div>
            <h2 id="seminar-admin-title">설문·평가 관리</h2>
            <p>강의별 설문 및 평가 응답을 확인하고 관리해요.</p>
          </div>
        </div>
        <a
          className="lct-seminar-admin-open"
          href={adminUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          <ExternalLink size={15} aria-hidden="true" />새 탭에서 열기
        </a>
      </header>
      <nav className="lct-seminar-links" aria-label="수강생 설문">
        <strong>수강생 설문</strong>
        {[
          ["데이터 분석", "data-intelligence"],
          ["AI 에이전트", "ai-agents"],
          ["ChatGPT", "chatgpt"],
        ].map(([course, slug]) => (
          <span key={course}>
            {course}
            <a
              href={`/surveys/${slug}/`}
              target="_blank"
              rel="noopener noreferrer"
            >
              강의 전 설문
            </a>
            <a
              href={`/surveys/${slug}/evaluation`}
              target="_blank"
              rel="noopener noreferrer"
            >
              강의 후 설문
            </a>
          </span>
        ))}
      </nav>
      <iframe
        src={adminUrl}
        title="설문·평가 관리 화면"
        sandbox="allow-downloads allow-forms allow-same-origin"
      />
    </section>
  );
}
