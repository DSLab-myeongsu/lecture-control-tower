import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

const BASE_PATH = "/api/dashboard/reports";
const STATUS_INTERVAL_MS = 10_000;
const RETRY_INTERVAL_MS = 5_000;

export interface Notice {
  text: string;
  detail: string;
  failed: boolean;
}

export interface ReportRow {
  group: string;
  createdAt: string;
  approvedAt: string | null;
  answered: string[];
  level: string;
  steps: string[];
  cases: number;
  issues: number;
  oneSource: boolean;
  // 승인 대기
  held: boolean;
  // 현재 강의 자료와 일치하는 리포트
  current: boolean;
  // 일괄 승인할 수 있는 리포트
  clean: boolean;
  learners: string[];
}

export interface ReportList {
  reports: ReportRow[];
  blocked: {
    group: string;
    answered: string[];
    level: string;
    reason: string;
    learners: string[];
  }[];
  progress: {
    making: string[];
    waiting: number;
    summaryOnly: number;
    problems: string[];
  };
}

export interface ReportSource {
  organization: string;
  sentence: string;
  quote: string;
  name: string;
  published: string;
  url: string;
  label: string;
}

export interface ReportDetailData extends ReportRow {
  problems: { slot: string; text: string }[];
  oneSources: { slot: string; reason: string; sources: ReportSource[] }[];
  sources: ReportSource[];
  others: ReportSource[];
}

export type LectureState =
  "empty" | "registered" | "running" | "ready" | "confirm" | "stopped";

export interface Lecture {
  id: string;
  title: string;
  state: LectureState;
  job: { name: string; log: string[]; error: string } | null;
  registered: { pages: number; concepts: number; practices: number } | null;
  reports: number;
  // 강의 자료가 바뀌어 다시 만들어야 하는 리포트 수
  outdated: number;
  // 다시 만들 리포트를 받는 수강생 수
  remake: number;
}

export interface DraftField {
  name: string;
  label: string;
  size: number;
  value: string;
  old: string;
  differs: boolean;
}

export interface DraftItem {
  id: string;
  kind: "new" | "edited" | "same" | "removed";
  tone: string;
  status: string;
  type: string;
  period: number;
  title: string;
  reason: string;
  rewrite: boolean;
  fields: DraftField[];
  slides: [number | null, number | null][];
}

export interface Draft {
  createdAt: string;
  fits: boolean;
  warnings: string[];
  cost: number;
  pages: number;
  concepts: number;
  practices: number;
  diff: {
    changed: number;
    added: number;
    removed: number;
    shifted: number;
  } | null;
  rows: {
    period: number;
    name: string;
    changed: boolean;
    reason: string;
    fields: DraftField[];
  }[];
  words: { changed: boolean; value: string; old: string };
  items: DraftItem[];
  shifted: [string, string, string][];
  affected: number;
  affectedLearners: string[];
  kept: number;
  excluded: [string, string][];
}

export interface LectureDetailData extends Lecture {
  fileName: string;
  samePages: number | null;
  draft: Draft | null;
}

export function reportUrl(path: string, params: Record<string, string> = {}) {
  const query = new URLSearchParams(params).toString();
  return `${BASE_PATH}${path}${query && `?${query}`}`;
}

async function readAnswer<T>(response: Response): Promise<T> {
  const answer = await response.json().catch(() => null);
  if (!response.ok || !answer)
    throw new Error(answer?.error ?? "요청을 처리하지 못했습니다.");
  return answer as T;
}

export async function sendReport(
  path: string,
  body: unknown,
  params: Record<string, string> = {},
): Promise<Notice> {
  const file = body instanceof File ? body : null;
  const response = await fetch(reportUrl(path, params), {
    method: "POST",
    headers: file
      ? {
          "Content-Type": "application/pdf",
          "X-Name": encodeURIComponent(file.name),
        }
      : { "Content-Type": "application/json" },
    body: file ?? JSON.stringify(body),
  });
  return await readAnswer<Notice>(response);
}

// 데이터를 조회하고 interval이 반환한 시간마다 갱신한다. 0이면 갱신하지 않는다.
export function useReportData<T>(url: string, interval: (data: T) => number) {
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<{
    url: string;
    data: T | null;
    error: string;
  }>({ url, data: null, error: "" });

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function load() {
      let delay = RETRY_INTERVAL_MS;
      try {
        const response = await fetch(url, { signal: controller.signal });
        const data = await readAnswer<T>(response);
        delay = interval(data);
        if (!controller.signal.aborted) setState({ url, data, error: "" });
      } catch (error) {
        if (!controller.signal.aborted)
          setState((previous) => ({
            url,
            data: previous.url === url ? previous.data : null,
            error: (error as Error).message,
          }));
      }
      if (delay && !controller.signal.aborted)
        timer = window.setTimeout(load, delay);
    }
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [url, interval, version]);

  const reload = useCallback(() => setVersion((value) => value + 1), []);
  const current = state.url === url;
  return {
    data: current ? state.data : null,
    error: current ? state.error : "",
    reload,
  };
}

interface ReportStatus {
  available: boolean;
  waiting?: number;
  costWarning?: string;
}

// 메뉴의 숫자와 경고가 같은 상태를 사용하므로 한 번만 조회한다.
let status: ReportStatus = { available: false };
let timer: number | undefined;
const listeners = new Set<() => void>();

export async function refreshReportStatus() {
  window.clearTimeout(timer);
  try {
    status = await readAnswer<ReportStatus>(await fetch(BASE_PATH));
  } catch {
    status = { available: false };
  }
  listeners.forEach((listener) => listener());
  window.clearTimeout(timer);
  if (listeners.size)
    timer = window.setTimeout(refreshReportStatus, STATUS_INTERVAL_MS);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) void refreshReportStatus();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.clearTimeout(timer);
  };
}

export function useReportStatus() {
  return useSyncExternalStore(subscribe, () => status);
}
