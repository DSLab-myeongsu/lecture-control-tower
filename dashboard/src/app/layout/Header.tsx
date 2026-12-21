import { PanelLeftClose, PanelLeftOpen, BookOpen } from "lucide-react";

import AnalysisSettings from "./AnalysisSettings";
import type { ConnectionStatus } from "../../shared/hooks/useLiveDashboard";

interface HeaderProps {
  lectureName?: string;
  connectionStatus: ConnectionStatus;
  isSidebarOpen: boolean;
  onSidebarToggle: () => void;
}

export default function Header({
  lectureName,
  connectionStatus,
  isSidebarOpen,
  onSidebarToggle,
}: HeaderProps) {
  return (
    <header className="header">
      <div className="header-brand">
        <button
          type="button"
          className="sidebar-toggle"
          onClick={onSidebarToggle}
          title={isSidebarOpen ? "사이드바 접기" : "사이드바 펼치기"}
          aria-expanded={isSidebarOpen}
          aria-label={isSidebarOpen ? "사이드바 접기" : "사이드바 펼치기"}
        >
          {isSidebarOpen ? (
            <PanelLeftClose size={22} />
          ) : (
            <PanelLeftOpen size={22} />
          )}
        </button>

        <img
          className="brand-logo"
          src="/favicon.svg"
          width="36"
          height="36"
          alt=""
        />
        <h1 className="brand-name">실습 도우미</h1>
      </div>
      {lectureName && lectureName !== "Lecture Control Tower" && (
        <div className="header-location" title={lectureName}>
          <BookOpen size={17} aria-hidden="true" />
          <span>{lectureName}</span>
        </div>
      )}
      <div className={`header-connection ${connectionStatus}`} role="status">
        <span aria-hidden="true" />
        {connectionStatus === "connected"
          ? "서버 연결됨"
          : connectionStatus === "connecting"
            ? "연결 중"
            : "재연결 중"}
      </div>
      <AnalysisSettings />
      <div className="header-profile">
        <div className="profile-avatar">TA</div>
        <span className="profile-name">강의 운영</span>
      </div>
    </header>
  );
}
