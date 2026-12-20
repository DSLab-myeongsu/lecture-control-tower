import {
  PanelLeftClose,
  PanelLeftOpen,
  MonitorCheck,
  ChevronRight,
} from "lucide-react";

import AnalysisSettings from "./AnalysisSettings";
import { NAVIGATION_ITEMS, type NavigationId } from "../navigation";
import type { ConnectionStatus } from "../../shared/hooks/useLiveDashboard";

interface HeaderProps {
  activeMenu: NavigationId;
  connectionStatus: ConnectionStatus;
  isSidebarOpen: boolean;
  onSidebarToggle: () => void;
}

export default function Header({
  activeMenu,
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

        <div className="brand-logo">
          <MonitorCheck size={23} aria-hidden="true" />
        </div>
        <div className="brand-text">
          <h1 className="brand-name">Lecture Control Tower</h1>
        </div>
      </div>

      <div className="header-location" aria-label="현재 메뉴">
        <ChevronRight size={16} aria-hidden="true" />
        {NAVIGATION_ITEMS.find((item) => item.id === activeMenu)?.label}
      </div>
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
        <div className="profile-text">
          <span className="profile-name">조교</span>
          <span className="profile-caption">운영 워크스페이스</span>
        </div>
      </div>
    </header>
  );
}
