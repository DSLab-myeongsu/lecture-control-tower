import {
  LayoutDashboard,
  ChartNoAxesCombined,
  Bell,
  ClipboardList,
  MessageSquare,
  ShieldCheck,
} from "lucide-react";

export const NAVIGATION_ITEMS = [
  {
    id: "dashboard",
    label: "대시보드",
    icon: LayoutDashboard,
  },
  {
    id: "help-requests",
    label: "조교 호출",
    icon: Bell,
  },
  {
    id: "online-questions",
    label: "온라인 질의응답",
    icon: MessageSquare,
  },
  {
    id: "activity-logs",
    label: "로그 관리",
    icon: ClipboardList,
  },
  {
    id: "lecture-analysis",
    label: "강의 분석",
    icon: ChartNoAxesCombined,
  },
  {
    id: "seminar-admin",
    label: "설문·평가 관리",
    icon: ShieldCheck,
  },
] as const;

export type NavigationId = (typeof NAVIGATION_ITEMS)[number]["id"];

export function isSeminarAdminAvailable(origin: string): boolean {
  return /^http:\/\/(localhost|127\.0\.0\.1):(5173|4173)$/.test(origin);
}
