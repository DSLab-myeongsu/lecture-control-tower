const clock = {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
} as const;

export function formatClock(value: string) {
  return new Date(value).toLocaleTimeString("ko-KR", clock);
}

export function formatDayClock(value: string | null) {
  return value
    ? new Date(value).toLocaleString("ko-KR", {
        month: "long",
        day: "numeric",
        ...clock,
      })
    : "—";
}
