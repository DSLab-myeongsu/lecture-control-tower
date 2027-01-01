import { PanelLeftClose, PanelLeftOpen, GraduationCap } from "lucide-react";

import { NAVIGATION_ITEMS, type NavigationId } from "../navigation";
import brandLogo from "./brand-robot.webp";
import AnalysisSettings from "./AnalysisSettings";
import type { ConnectionStatus } from "../../shared/hooks/useLiveDashboard";

interface HeaderProps {
  activeMenu: NavigationId;
  connectionStatus: ConnectionStatus;
  isSidebarOpen: boolean;
  onSidebarToggle: () => void;
  onHome: () => void;
}

export default function Header({
  activeMenu,
  connectionStatus,
  isSidebarOpen,
  onSidebarToggle,
  onHome,
}: HeaderProps) {
  const menuLabel = NAVIGATION_ITEMS.find(
    (item) => item.id === activeMenu,
  )?.label;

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

        <h1 className="brand-heading">
          <button
            type="button"
            className="brand-home"
            onClick={onHome}
            title="첫 화면으로 이동"
          >
            <img
              className="brand-logo"
              src={brandLogo}
              width="48"
              height="48"
              alt=""
            />
            <span className="brand-name">Application Name</span>
          </button>
        </h1>
      </div>
      <nav className="header-location" aria-label="현재 위치">
        <GraduationCap size={17} aria-hidden="true" />
        <span className="header-menu" aria-current="page">
          {menuLabel}
        </span>
      </nav>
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
        <span className="profile-name">
          <span>조교</span>
        </span>
      </div>
    </header>
  );
}
