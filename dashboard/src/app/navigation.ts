import {
  LayoutDashboard,
  ChartNoAxesCombined,
  Bell,
  ClipboardList,
  MessageSquare,
  GraduationCap,
  ShieldCheck,
} from "lucide-react";

export const NAVIGATION_ITEMS = [
  {
    id: "dashboard",
    label: "실습 현황",
    icon: LayoutDashboard,
  },
  {
    id: "help-requests",
    label: "조교 호출",
    icon: Bell,
  },
  {
    id: "online-questions",
    label: "실습 질문",
    icon: MessageSquare,
  },
  {
    id: "professor",
    label: "교수님 질문",
    icon: GraduationCap,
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
  return /^https?:\/\//.test(origin);
}
