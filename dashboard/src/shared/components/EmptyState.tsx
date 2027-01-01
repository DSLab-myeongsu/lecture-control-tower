import type { ReactNode } from "react";
import illustration from "../../app/layout/sidebar-robot.webp";

// 표시할 항목이 없는 목록의 안내
export function EmptyState({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="lct-card lct-empty-history">
      <img src={illustration} alt="" width="96" height="96" />
      <strong>{title}</strong>
      {children && <span>{children}</span>}
    </div>
  );
}
