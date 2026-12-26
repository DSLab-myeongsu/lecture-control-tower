import type { NavigationId } from "./navigation";
import type { Seat } from "../shared/types/dashboard";

export type HistorySeat = Pick<Seat, "id" | "label">;

export interface DashboardRoute {
  menu: NavigationId;
  historySeat: HistorySeat | null;
}

export function readDashboardRoute(hash: string): DashboardRoute {
  const [page, query = ""] = hash.replace(/^#/, "").split("?", 2);
  switch (page) {
    case "help-requests": {
      const params = new URLSearchParams(query);
      const seatId = params.get("seat");
      const label = params.get("label");
      return {
        menu: page,
        historySeat:
          seatId && /^(?:seat-[1-9]\d{0,8}|online-[1-9]\d{0,8})$/.test(seatId)
            ? { id: seatId, label: label || seatId }
            : null,
      };
    }
    case "online-questions":
    case "professor":
    case "activity-logs":
    case "lecture-analysis":
    case "seminar-admin":
    case "report-approval":
    case "lecture-materials":
      return { menu: page, historySeat: null };
    default:
      return { menu: "dashboard", historySeat: null };
  }
}

export function formatDashboardRoute({
  menu,
  historySeat,
}: DashboardRoute): string {
  if (menu !== "help-requests" || !historySeat) return `#${menu}`;
  const params = new URLSearchParams({
    seat: historySeat.id,
    label: historySeat.label,
  });
  return `#${menu}?${params}`;
}
