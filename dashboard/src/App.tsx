import { useEffect, useState } from "react";
import DashboardLayout from "./app/layout/DashboardLayout";
import { isSeminarAdminAvailable, type NavigationId } from "./app/navigation";
import DashboardPage from "./features/seating/DashboardPage";
import OnlineQuestionsPage from "./features/onlineQuestions/OnlineQuestionsPage";
import HelpRequestsPage from "./features/helpRequests/HelpRequestsPage";
import HelpRequestNotifications from "./features/helpRequests/components/HelpRequestNotifications";
import { useLiveDashboard } from "./shared/hooks/useLiveDashboard";
import ActivityLogsPage from "./features/activityLogs/ActivityLogsPage";
import LectureAnalysisPage from "./features/lectureAnalysis/LectureAnalysisPage";
import SeminarAdminPage from "./features/seminarAdmin/SeminarAdminPage";
import type { Seat } from "./shared/types/dashboard";
import {
  formatDashboardRoute,
  readDashboardRoute,
  type DashboardRoute,
} from "./app/dashboardRoute";

export default function App() {
  const [route, setRoute] = useState(() =>
    readDashboardRoute(window.location.hash),
  );
  const { menu, historySeat } = route;
  const activeMenu =
    menu === "seminar-admin" && !isSeminarAdminAvailable(window.location.origin)
      ? "dashboard"
      : menu;
  const live = useLiveDashboard();

  useEffect(() => {
    function syncRoute() {
      setRoute(readDashboardRoute(window.location.hash));
    }
    window.addEventListener("hashchange", syncRoute);
    syncRoute();
    return () => window.removeEventListener("hashchange", syncRoute);
  }, []);

  function navigate(nextRoute: DashboardRoute) {
    const nextHash = formatDashboardRoute(nextRoute);
    if (
      nextHash ===
      formatDashboardRoute(readDashboardRoute(window.location.hash))
    )
      return;
    window.location.hash = nextHash;
    setRoute(nextRoute);
  }

  function changeMenu(menu: NavigationId) {
    navigate({ menu, historySeat: null });
  }

  const [focusSeat, setFocusSeat] = useState<{ id: string; snapshotId?: string } | null>(null);
  function showWork(id: string, snapshotId?: string) {
    changeMenu("dashboard");
    setFocusSeat({ id, snapshotId });
  }
  function openSeatHistory(seat: Seat) {
    navigate({
      menu: "help-requests",
      historySeat: { id: seat.id, label: seat.label },
    });
  }

  return (
    <DashboardLayout
      lectureName={live.serverRun?.lectureName}
      activeMenu={activeMenu}
      onMenuChange={changeMenu}
      professorCount={
        live.onlineQuestions.filter(
          (q) => q.kind === "professor" && !q.answeredAt,
        ).length
      }
      pendingQuestionCount={
        live.onlineQuestions.filter(
          (question) => question.kind !== "professor" && !question.answeredAt,
        ).length
      }
      pendingHelpCount={live.pendingHelpRequests.length}
      connectionStatus={live.connectionStatus}
    >
      <HelpRequestNotifications onShowWork={showWork}
        pendingRequests={live.pendingHelpRequests}
        studentStatuses={live.studentStatuses}
        acceptedNotices={live.acceptedNotices}
        connectionStatus={live.connectionStatus}
      />
      <div hidden={activeMenu !== "dashboard"}>
        <DashboardPage focusSeat={focusSeat}
          key={live.serverRun?.id ?? "connecting"}
          {...live}
          onOpenHelpRequests={openSeatHistory}
          viewingEnabled={activeMenu === "dashboard"}
        />
      </div>
      {activeMenu === "help-requests" && (
        <HelpRequestsPage onShowWork={showWork}
          key={`${live.serverRun?.id ?? "connecting"}:${historySeat?.id ?? "all"}`}
          {...live}
          historySeat={historySeat}
          onShowAll={() => changeMenu("help-requests")}
          onBack={() => changeMenu("dashboard")}
        />
      )}
      {(activeMenu === "online-questions" || activeMenu === "professor") && (
        <OnlineQuestionsPage
          key={activeMenu + (live.serverRun?.id ?? "connecting")}
          professor={activeMenu === "professor"}
          questions={live.onlineQuestions.filter(
            (q) => (q.kind === "professor") === (activeMenu === "professor"),
          )}
          studentStatuses={live.studentStatuses}
          connected={live.connectionStatus === "connected"}
        />
      )}
      {activeMenu === "activity-logs" && (
        <ActivityLogsPage key={live.serverRun?.id ?? "connecting"} {...live} />
      )}
      {activeMenu === "lecture-analysis" && <LectureAnalysisPage {...live} />}
      {activeMenu === "seminar-admin" && <SeminarAdminPage />}
    </DashboardLayout>
  );
}
