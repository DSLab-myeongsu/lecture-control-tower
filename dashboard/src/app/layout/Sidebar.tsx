import {
  isSeminarAdminAvailable,
  NAVIGATION_ITEMS,
  type NavigationId,
} from "../navigation";

interface SidebarProps {
  activeMenu: NavigationId;
  pendingHelpCount: number;
  pendingQuestionCount: number;
  onMenuChange: (menuId: NavigationId) => void;
}

export default function Sidebar({
  activeMenu,
  onMenuChange,
  pendingHelpCount,
  pendingQuestionCount,
}: SidebarProps) {
  return (
    <aside className="sidebar">
      <div className="sidebar-title">WORKSPACE</div>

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
              : 0;
          const hasPending = pendingCount > 0;

          return (
            <button
              key={menuItem.id}
              type="button"
              className={`sidebar-menu ${isActive ? "active" : ""} ${isHelpMenu || menuItem.id === "online-questions" ? "sidebar-help-menu" : ""} ${hasPending ? "has-pending" : ""}`}
              aria-pressed={isActive}
              aria-current={isActive ? "page" : undefined}
              onClick={() => onMenuChange(menuItem.id)}
            >
              <span className="sidebar-menu-icon">
                <MenuIcon size={19} aria-hidden="true" />
              </span>
              <span className="sidebar-menu-label">{menuItem.label}</span>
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
          );
        })}
      </nav>

      <div className="sidebar-footer">
        <strong>Lecture Control Tower</strong>Version 0.0.1
      </div>
    </aside>
  );
}
