import { ExternalLink, ShieldCheck } from "lucide-react";
import "./seminarAdmin.css";

const adminUrl = "http://127.0.0.1:8004/admin";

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
            <p>강의별 응답과 좌석별 기록을 조회하고 보고서를 확인합니다.</p>
          </div>
        </div>
        <a
          className="lct-seminar-admin-open"
          href={adminUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          <ExternalLink size={15} aria-hidden="true" />
          새 탭에서 열기
        </a>
      </header>
      <iframe
        src={adminUrl}
        title="설문·평가 관리 화면"
        sandbox="allow-downloads allow-forms allow-same-origin"
      />
    </section>
  );
}
