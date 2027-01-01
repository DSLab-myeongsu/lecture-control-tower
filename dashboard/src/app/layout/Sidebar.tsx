import { Fragment } from "react";
import ReportCount from "../../features/reports/ReportCount";
import type { ConnectionStatus } from "../../shared/hooks/useLiveDashboard";
import ServerConnection from "./ServerConnection";
import {
  isSeminarAdminAvailable,
  NAVIGATION_GROUPS,
  NAVIGATION_ITEMS,
  type NavigationId,
} from "../navigation";

interface SidebarProps {
  activeMenu: NavigationId;
  pendingHelpCount: number;
  professorCount: number;
  pendingQuestionCount: number;
  connectionStatus: ConnectionStatus;
  onMenuOpen: (menuId: NavigationId) => void;
}

export default function Sidebar({
  activeMenu,
  onMenuOpen,
  pendingHelpCount,
  professorCount,
  pendingQuestionCount,
  connectionStatus,
}: SidebarProps) {
  return (
    <aside className="sidebar">
      <nav className="sidebar-navigation" aria-label="주 메뉴">
        {NAVIGATION_ITEMS.map((menuItem) => {
          if (
            menuItem.id === "seminar-admin" &&
            !isSeminarAdminAvailable(window.location.origin)
          )
            return null;

          const group = NAVIGATION_GROUPS.find(
            ({ first }) => first === menuItem.id,
          );
          const MenuIcon = menuItem.icon;
          const isActive = activeMenu === menuItem.id;
          const isHelpMenu = menuItem.id === "help-requests";
          const pendingCount = isHelpMenu
            ? pendingHelpCount
            : menuItem.id === "online-questions"
              ? pendingQuestionCount
              : menuItem.id === "professor"
                ? professorCount
                : 0;
          const hasPending = pendingCount > 0;

          return (
            <Fragment key={menuItem.id}>
              {group && <div className="sidebar-title">{group.label}</div>}
              <button
                type="button"
                className={`sidebar-menu ${isActive ? "active" : ""} ${isHelpMenu || menuItem.id === "online-questions" || menuItem.id === "professor" ? "sidebar-help-menu" : ""} ${hasPending ? "has-pending" : ""}`}
                aria-pressed={isActive}
                aria-current={isActive ? "page" : undefined}
                onClick={() => onMenuOpen(menuItem.id)}
              >
                <span className="sidebar-menu-icon">
                  <MenuIcon size={18} strokeWidth={1.8} aria-hidden="true" />
                </span>
                <span className="sidebar-menu-label">{menuItem.label}</span>
                {menuItem.id === "report-approval" && <ReportCount />}
                {hasPending && (
                  <span
                    className="sidebar-help-count"
                    aria-label={`${isHelpMenu ? "미수락 호출" : "미답변 질문"} ${pendingCount}건`}
                    title={`${isHelpMenu ? "미수락 호출" : "미답변 질문"} ${pendingCount}건`}
                  >
                    {pendingCount > 99 ? "99+" : pendingCount}
                  </span>
                )}
              </button>
            </Fragment>
          );
        })}
      </nav>

      <div className="sidebar-footer">
        <ServerConnection status={connectionStatus} />
      </div>
    </aside>
  );
}
