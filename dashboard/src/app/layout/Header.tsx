import type { ReactNode } from "react";
import { CalendarDays, PanelLeftClose, PanelLeftOpen } from "lucide-react";

import { navigationGroup, type NavigationId } from "../navigation";
import brandLogo from "./brand-robot.webp";
import AnalysisSettings from "./AnalysisSettings";
import ServerConnection from "./ServerConnection";
import type { ConnectionStatus } from "../../shared/hooks/useLiveDashboard";

interface HeaderProps {
  activeMenu: NavigationId;
  connectionStatus: ConnectionStatus;
  isSidebarOpen: boolean;
  // 접은 호출 알림과 지원 시작 안내
  notice?: ReactNode;
  onSidebarToggle: () => void;
  onHome: () => void;
}

export default function Header({
  activeMenu,
  connectionStatus,
  isSidebarOpen,
  notice,
  onSidebarToggle,
  onHome,
}: HeaderProps) {
  const { label: groupLabel, icon: GroupIcon } = navigationGroup(activeMenu);

  return (
    <header className="header">
      <div className="header-brand">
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
              width="36"
              height="36"
              alt=""
            />
            <span className="brand-name">Lecture Control Tower</span>
          </button>
        </h1>

        <button
          type="button"
          className="sidebar-toggle"
          onClick={onSidebarToggle}
          title={isSidebarOpen ? "사이드바 접기" : "사이드바 펼치기"}
          aria-expanded={isSidebarOpen}
          aria-label={isSidebarOpen ? "사이드바 접기" : "사이드바 펼치기"}
        >
          {isSidebarOpen ? (
            <PanelLeftClose size={18} />
          ) : (
            <PanelLeftOpen size={18} />
          )}
        </button>
      </div>
      <div className="header-location">
        <GroupIcon size={17} strokeWidth={1.8} aria-hidden="true" />
        <span>{groupLabel}</span>
      </div>
      <div className="header-notice">{notice}</div>
      {!isSidebarOpen && <ServerConnection status={connectionStatus} />}
      <div className="class-date">
        <CalendarDays size={16} aria-hidden="true" />
        {new Date().toLocaleDateString("ko-KR", {
          month: "long",
          day: "numeric",
          weekday: "long",
        })}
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
