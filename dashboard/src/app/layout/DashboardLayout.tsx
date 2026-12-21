import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ConnectionStatus } from "../../shared/hooks/useLiveDashboard";
import type { NavigationId } from "../navigation";

import Header from "./Header";
import Sidebar from "./Sidebar";

interface DashboardLayoutProps {
  activeMenu: NavigationId;
  lectureName?: string;
  onMenuChange: (menuId: NavigationId) => void;
  pendingHelpCount: number;
  professorCount: number;
  pendingQuestionCount: number;
  connectionStatus: ConnectionStatus;
  children?: ReactNode;
}

export default function DashboardLayout({
  activeMenu,
  lectureName,
  onMenuChange,
  pendingHelpCount,
  professorCount,
  pendingQuestionCount,
  connectionStatus,
  children,
}: DashboardLayoutProps) {
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const contentRef = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    contentRef.current?.scrollTo({ top: 0, left: 0 });
  }, [activeMenu]);

  const toggleSidebar = () => {
    setIsSidebarOpen((previousState) => !previousState);
  };

  return (
    <div
      className={`dashboard-layout ${isSidebarOpen ? "" : "sidebar-collapsed"}`}
    >
      <Header
        lectureName={lectureName}
        connectionStatus={connectionStatus}
        isSidebarOpen={isSidebarOpen}
        onSidebarToggle={toggleSidebar}
      />

      {isSidebarOpen && (
        <Sidebar
          activeMenu={activeMenu}
          onMenuChange={onMenuChange}
          pendingHelpCount={pendingHelpCount}
          professorCount={professorCount}
          pendingQuestionCount={pendingQuestionCount}
        />
      )}

      <main ref={contentRef} className="dashboard-content">
        {children}
      </main>
    </div>
  );
}
