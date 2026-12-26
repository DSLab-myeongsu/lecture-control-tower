import { Fragment } from "react";
import illustration from "./sidebar-robot.webp";
import ReportCount from "../../features/reports/ReportCount";
import {
  isSeminarAdminAvailable,
  NAVIGATION_ITEMS,
  type NavigationId,
} from "../navigation";

interface SidebarProps {
  activeMenu: NavigationId;
  pendingHelpCount: number;
  professorCount: number;
  pendingQuestionCount: number;
  onMenuChange: (menuId: NavigationId) => void;
}

export default function Sidebar({
  activeMenu,
  onMenuChange,
  pendingHelpCount,
  professorCount,
  pendingQuestionCount,
}: SidebarProps) {
  return (
    <aside className="sidebar">
      <div className="sidebar-title">수업 운영</div>

      <nav className="sidebar-navigation" aria-label="주 메뉴">
        {NAVIGATION_ITEMS.map((menuItem) => {
          if (
            menuItem.id === "seminar-admin" &&
            !isSeminarAdminAvailable(window.location.origin)
          )
            return null;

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
              {menuItem.id === "activity-logs" && (
                <div className="sidebar-title">기록과 분석</div>
              )}
              {menuItem.id === "report-approval" && (
                <div className="sidebar-title">수강생 리포트</div>
              )}
              <button
                type="button"
                className={`sidebar-menu ${isActive ? "active" : ""} ${isHelpMenu || menuItem.id === "online-questions" || menuItem.id === "professor" ? "sidebar-help-menu" : ""} ${hasPending ? "has-pending" : ""}`}
                aria-pressed={isActive}
                aria-current={isActive ? "page" : undefined}
                onClick={() => onMenuChange(menuItem.id)}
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
        <img src={illustration} alt="" width="132" height="132" />
        <span className="sidebar-brand-name">Application Name</span>
      </div>
    </aside>
  );
}
