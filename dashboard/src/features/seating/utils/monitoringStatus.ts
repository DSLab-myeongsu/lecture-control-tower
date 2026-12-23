import type { StudentStatus } from "../../../shared/types/dashboard";

export type MonitoringTone = "normal" | "warning" | "error" | "muted";

export interface MonitoringStatusSummary {
  tone: MonitoringTone;
  label: string;
  details: string[];
}

type TelemetrySummary = NonNullable<StudentStatus["telemetrySummary"]>;

const terminalCoverageLabels: Record<
  NonNullable<TelemetrySummary["monitoring"]>["terminalCoverage"],
  string | null
> = {
  integrated: null,
  partial: "터미널 일부 추적",
  none: "터미널 미연동",
  unknown: null,
};

export function summarizeMonitoringStatus(
  connected: boolean,
  telemetrySummary?: TelemetrySummary | null,
): MonitoringStatusSummary {
  if (!connected) {
    return { tone: "muted", label: "확인 불가", details: [] };
  }
  const monitoring = telemetrySummary?.monitoring;
  if (!monitoring) {
    return { tone: "muted", label: "정보 없음", details: [] };
  }

  const errors: string[] = [];
  const warnings: string[] = [];
  const info: string[] = [];
  const history: string[] = [];

  const hasActiveError =
    monitoring.collectionFailed || monitoring.deliveryFailed;
  const hasActiveWarning = monitoring.collectionPartial === true;

  if (monitoring.collectionFailed) errors.push("수집 실패");
  if (monitoring.deliveryFailed) errors.push("전송 실패");
  if (monitoring.deliveryLossCount && monitoring.deliveryLossCount > 0) {
    const label = `전송 유실 ${monitoring.deliveryLossCount}건`;
    if (hasActiveError) errors.push(label);
    else history.push(`과거 ${label}`);
  }
  if (monitoring.droppedCaptures && monitoring.droppedCaptures > 0) {
    const label = `수집 누락 ${monitoring.droppedCaptures}건`;
    if (hasActiveWarning || hasActiveError) warnings.push(label);
    else history.push(`과거 ${label}`);
  }
  if (monitoring.collectionPartial) warnings.push("일부 수집");

  const terminalNote = terminalCoverageLabels[monitoring.terminalCoverage];
  if (terminalNote) info.push(terminalNote);
  if (monitoring.collecting) info.push("수집 중");
  if (monitoring.pendingUploads > 0) {
    info.push(`전송 대기 ${monitoring.pendingUploads}건`);
  }

  const details = [...errors, ...warnings, ...info, ...history];

  if (errors.length > 0) {
    return {
      tone: "error",
      label: errors.join(" · "),
      details,
    };
  }
  if (warnings.length > 0) {
    return {
      tone: "warning",
      label: warnings.join(" · "),
      details,
    };
  }
  if (info.length > 0) {
    return {
      tone: "normal",
      label: info.join(" · "),
      details,
    };
  }
  return { tone: "normal", label: "정상", details: [] };
}
