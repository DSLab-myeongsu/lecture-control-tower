import {
  BookOpen,
  FileCheck,
  LayoutDashboard,
  ChartNoAxesCombined,
  Bell,
  ClipboardList,
  MessageSquare,
  Presentation,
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
    label: "조교 질문",
    icon: MessageSquare,
  },
  {
    id: "professor",
    label: "강사 질문",
    icon: Presentation,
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
  {
    id: "report-approval",
    label: "리포트 승인",
    icon: FileCheck,
  },
  {
    id: "lecture-materials",
    label: "강의 자료 관리",
    icon: BookOpen,
  },
] as const;

export type NavigationId = (typeof NAVIGATION_ITEMS)[number]["id"];

export function isSeminarAdminAvailable(origin: string): boolean {
  return /^https?:\/\//.test(origin);
}
