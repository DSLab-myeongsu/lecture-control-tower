import { Activity, useEffect, useMemo, useState } from "react";
import DashboardLayout from "./app/layout/DashboardLayout";
import { isSeminarAdminAvailable, type NavigationId } from "./app/navigation";
import DashboardPage from "./features/seating/DashboardPage";
import OnlineQuestionsPage from "./features/onlineQuestions/OnlineQuestionsPage";
import HelpRequestsPage from "./features/helpRequests/HelpRequestsPage";
import HelpRequestNotifications from "./features/helpRequests/components/HelpRequestNotifications";
import HelpRequestStatus from "./features/helpRequests/components/HelpRequestStatus";
import { useLiveDashboard } from "./shared/hooks/useLiveDashboard";
import ActivityLogsPage from "./features/activityLogs/ActivityLogsPage";
import SeminarAdminPage from "./features/seminarAdmin/SeminarAdminPage";
import ReportFeature from "./features/reports/ReportFeature";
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
  const [isHelpExpanded, setIsHelpExpanded] = useState(true);
  // 메뉴별 첫 화면으로 돌아간 횟수. 값이 바뀌면 해당 메뉴의 화면을 새로 연다.
  const [visits, setVisits] = useState<Partial<Record<NavigationId, number>>>(
    {},
  );
  const visitKey = (menu: NavigationId) =>
    `${live.serverRun?.id ?? "connecting"}:${visits[menu] ?? 0}`;

  useEffect(() => {
    function syncRoute() {
      const nextRoute = readDashboardRoute(window.location.hash);
      setRoute((currentRoute) =>
        formatDashboardRoute(currentRoute) === formatDashboardRoute(nextRoute)
          ? currentRoute
          : nextRoute,
      );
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

  // 왼쪽 메뉴와 로고는 이전에 보던 상세 화면 대신 메뉴의 첫 화면을 연다.
  function openMenu(menu: NavigationId) {
    if (menu === "dashboard") setFocusSeat(null);
    setVisits((current) => ({ ...current, [menu]: (current[menu] ?? 0) + 1 }));
    changeMenu(menu);
  }

  const [focusSeat, setFocusSeat] = useState<{
    id: string;
    snapshotId?: string;
  } | null>(null);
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

  const {
    professorQuestions,
    assistantQuestions,
    professorCount,
    pendingQuestionCount,
  } = useMemo(() => {
    const professor = [];
    const assistant = [];
    let pendingProfessor = 0;
    let pendingAssistant = 0;
    for (const question of live.onlineQuestions) {
      if (question.kind === "professor") {
        professor.push(question);
        if (!question.answeredAt && !question.presentedAt) pendingProfessor++;
      } else {
        assistant.push(question);
        if (!question.tags?.length) pendingAssistant++;
      }
    }
    return {
      professorQuestions: professor,
      assistantQuestions: assistant,
      professorCount: pendingProfessor,
      pendingQuestionCount: pendingAssistant,
    };
  }, [live.onlineQuestions]);

  return (
    <DashboardLayout
      activeMenu={activeMenu}
      visit={visits[activeMenu] ?? 0}
      onMenuOpen={openMenu}
      professorCount={professorCount}
      pendingQuestionCount={pendingQuestionCount}
      pendingHelpCount={live.pendingHelpRequests.length}
      connectionStatus={live.connectionStatus}
      headerNotice={
        <HelpRequestStatus
          pendingCount={live.pendingHelpRequests.length}
          studentStatuses={live.studentStatuses}
          acceptedNotices={live.acceptedNotices}
          isExpanded={isHelpExpanded}
          onExpand={() => setIsHelpExpanded(true)}
        />
      }
    >
      <HelpRequestNotifications
        onShowWork={showWork}
        pendingRequests={live.pendingHelpRequests}
        studentStatuses={live.studentStatuses}
        connectionStatus={live.connectionStatus}
        isExpanded={isHelpExpanded}
        onFold={() => setIsHelpExpanded(false)}
      />
      <ReportFeature activeMenu={activeMenu} visits={visits} />
      <div hidden={activeMenu !== "dashboard"}>
        <DashboardPage
          focusSeat={focusSeat}
          key={visitKey("dashboard")}
          {...live}
          onOpenHelpRequests={openSeatHistory}
          viewingEnabled={activeMenu === "dashboard"}
        />
      </div>
      <Activity mode={activeMenu === "help-requests" ? "visible" : "hidden"}>
        <HelpRequestsPage
          onShowWork={showWork}
          key={`${visitKey("help-requests")}:${historySeat?.id ?? "all"}`}
          {...live}
          historySeat={historySeat}
          onShowAll={() => changeMenu("help-requests")}
          onBack={() => changeMenu("dashboard")}
        />
      </Activity>
      {(["online-questions", "professor"] as const).map((questionMenu) => (
        <Activity
          key={questionMenu}
          mode={activeMenu === questionMenu ? "visible" : "hidden"}
        >
          <OnlineQuestionsPage
            key={visitKey(questionMenu)}
            professor={questionMenu === "professor"}
            availableTags={live.questionTags}
            questions={
              questionMenu === "professor"
                ? professorQuestions
                : assistantQuestions
            }
            connected={live.connectionStatus === "connected"}
          />
        </Activity>
      ))}
      <Activity mode={activeMenu === "activity-logs" ? "visible" : "hidden"}>
        <ActivityLogsPage
          key={visitKey("activity-logs")}
          {...live}
          active={activeMenu === "activity-logs"}
        />
      </Activity>
      {activeMenu === "seminar-admin" && (
        <SeminarAdminPage key={visitKey("seminar-admin")} />
      )}
    </DashboardLayout>
  );
}
