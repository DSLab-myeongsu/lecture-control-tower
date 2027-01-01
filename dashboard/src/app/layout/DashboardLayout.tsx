import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ConnectionStatus } from "../../shared/hooks/useLiveDashboard";
import type { NavigationId } from "../navigation";

import Header from "./Header";
import Sidebar from "./Sidebar";

interface DashboardLayoutProps {
  activeMenu: NavigationId;
  // 현재 메뉴의 첫 화면을 연 횟수
  visit: number;
  onMenuOpen: (menuId: NavigationId) => void;
  pendingHelpCount: number;
  professorCount: number;
  pendingQuestionCount: number;
  connectionStatus: ConnectionStatus;
  headerNotice?: ReactNode;
  children?: ReactNode;
}

export default function DashboardLayout({
  activeMenu,
  visit,
  onMenuOpen,
  pendingHelpCount,
  professorCount,
  pendingQuestionCount,
  connectionStatus,
  headerNotice,
  children,
}: DashboardLayoutProps) {
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const contentRef = useRef<HTMLElement>(null);

  const scrollPositions = useRef(new Map<string, number>());

  const scrollKey = `${activeMenu}:${visit}`;

  useLayoutEffect(() => {
    contentRef.current?.scrollTo({
      top: scrollPositions.current.get(scrollKey) ?? 0,
      left: 0,
    });
  }, [scrollKey]);

  const toggleSidebar = () => {
    setIsSidebarOpen((previousState) => !previousState);
  };

  return (
    <div
      className={`dashboard-layout ${isSidebarOpen ? "" : "sidebar-collapsed"}`}
    >
      <Header
        activeMenu={activeMenu}
        connectionStatus={connectionStatus}
        isSidebarOpen={isSidebarOpen}
        notice={headerNotice}
        onSidebarToggle={toggleSidebar}
        onHome={() => onMenuOpen("dashboard")}
      />

      {isSidebarOpen && (
        <Sidebar
          activeMenu={activeMenu}
          onMenuOpen={onMenuOpen}
          pendingHelpCount={pendingHelpCount}
          professorCount={professorCount}
          pendingQuestionCount={pendingQuestionCount}
          connectionStatus={connectionStatus}
        />
      )}

      <main
        ref={contentRef}
        className="dashboard-content"
        onScroll={({ currentTarget }) => {
          scrollPositions.current.set(scrollKey, currentTarget.scrollTop);
          // 내용을 내리면 상단에 고정된 호출 알림 아래에 선을 표시한다.
          currentTarget.toggleAttribute(
            "data-scrolled",
            currentTarget.scrollTop > 0,
          );
        }}
      >
        {children}
      </main>
    </div>
  );
}
