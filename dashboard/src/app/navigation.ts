import {
  BookOpen,
  FileCheck,
  LayoutDashboard,
  Bell,
  ChartColumn,
  ClipboardList,
  Files,
  LayoutGrid,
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

// 사이드바와 상단에 표시하는 메뉴 묶음. first는 묶음의 첫 메뉴이다.
export const NAVIGATION_GROUPS = [
  { first: "dashboard", label: "수업 운영", icon: LayoutGrid },
  { first: "activity-logs", label: "기록과 분석", icon: ChartColumn },
  { first: "report-approval", label: "수강생 리포트", icon: Files },
] as const;

export function navigationGroup(menu: NavigationId) {
  const order = (id: NavigationId) =>
    NAVIGATION_ITEMS.findIndex((item) => item.id === id);
  return (
    NAVIGATION_GROUPS.findLast((group) => order(group.first) <= order(menu)) ??
    NAVIGATION_GROUPS[0]
  );
}

export function isSeminarAdminAvailable(origin: string): boolean {
  return /^https?:\/\//.test(origin);
}
