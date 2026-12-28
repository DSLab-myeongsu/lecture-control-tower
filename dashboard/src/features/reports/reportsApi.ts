import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { dashboardEvents } from "../../shared/dashboardEvents.ts";
import { dashboardReadSignal } from "../../shared/dashboardReadTimeout.ts";

const BASE_PATH = "/api/dashboard/reports";

import {
  matchesReportEvent,
  type ReportChangeEvent,
  type ReportEventScope,
} from "./reportView.ts";

export { matchesReportEvent, type ReportEventScope };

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
    throw Object.assign(
      new Error(answer?.error ?? "요청을 처리하지 못했습니다."),
      { status: response.status },
    );
  return answer as T;
}

export async function sendReport(
  path: string,
  body: unknown,
  params: Record<string, string> = {},
  signal?: AbortSignal,
): Promise<Notice> {
  const file = body instanceof File ? body : null;
  const timeoutSignal = AbortSignal.timeout(
    file || path.includes("approve") || path.includes("lecture/save")
      ? 120_000
      : 30_000,
  );
  const response = await fetch(reportUrl(path, params), {
    method: "POST",
    headers: file
      ? {
          "Content-Type": "application/pdf",
          "X-Name": encodeURIComponent(file.name),
        }
      : { "Content-Type": "application/json" },
    body: file ?? JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
  });
  return await readAnswer<Notice>(response);
}

interface ReportDataOptions<T> {
  scope?: ReportEventScope;
  lectureId?: string;
  shouldRefresh?: (data: T | null) => boolean;
}

// 최초 조회와 WebSocket 상태 변경·재연결 이벤트 시에만 HTTP로 최신 데이터를 동기화한다.
export function useReportData<T>(
  url: string,
  options: ReportDataOptions<T> = {},
) {
  const { scope, lectureId, shouldRefresh } = options;
  const shouldRefreshRef = useRef(shouldRefresh);
  useEffect(() => {
    shouldRefreshRef.current = shouldRefresh;
  }, [shouldRefresh]);
  const latestDataRef = useRef<T | null>(null);
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<{
    url: string;
    data: T | null;
    error: string;
  }>({ url, data: null, error: "" });

  useEffect(() => {
    latestDataRef.current = null;
    const controller = new AbortController();
    let running = false;
    let dirty = false;
    let accessDenied = false;

    async function load() {
      if (controller.signal.aborted || accessDenied) return;
      if (running) {
        dirty = true;
        return;
      }
      running = true;
      try {
        do {
          dirty = false;
          try {
            const response = await fetch(url, {
              cache: "no-store",
              signal: dashboardReadSignal(controller.signal),
            });
            const data = await readAnswer<T>(response);
            if (!controller.signal.aborted) {
              latestDataRef.current = data;
              setState({ url, data, error: "" });
            }
          } catch (error) {
            if (isReportAccessDenied(error)) accessDenied = true;
            if (!controller.signal.aborted)
              setState((previous) => ({
                url,
                data: previous.url === url ? previous.data : null,
                error: (error as Error).message,
              }));
          }
        } while (dirty && !controller.signal.aborted && !accessDenied);
      } finally {
        running = false;
      }
    }

    const canAutoRefresh = () =>
      !accessDenied &&
      (!shouldRefreshRef.current ||
        shouldRefreshRef.current(latestDataRef.current));

    const onReportChange = (event?: ReportChangeEvent) => {
      if (!scope) return;
      if (!matchesReportEvent(event, scope, lectureId)) return;
      if (canAutoRefresh()) void load();
    };
    const onConnect = () => {
      if (!scope) return;
      accessDenied = false;
      if (canAutoRefresh()) void load();
    };

    if (scope) {
      dashboardEvents.on("reports:changed", onReportChange);
      dashboardEvents.on("connect", onConnect);
    }
    void load();
    return () => {
      controller.abort();
      if (scope) {
        dashboardEvents.off("reports:changed", onReportChange);
        dashboardEvents.off("connect", onConnect);
      }
    };
  }, [url, scope, lectureId, version]);

  const reload = useCallback(() => setVersion((value) => value + 1), []);
  const current = state.url === url;
  return {
    data: current ? state.data : null,
    error: current ? state.error : "",
    reload,
  };
}

function isReportAccessDenied(error: unknown) {
  return [401, 403].includes((error as { status?: number })?.status ?? 0);
}

interface ReportStatus {
  available: boolean;
  waiting?: number;
  costWarning?: string;
}

// 메뉴의 숫자와 경고가 같은 상태를 사용하므로 한 번만 조회하고 WebSocket 이벤트로 동기화한다.
let status: ReportStatus = { available: false };
let statusLoading = false;
let statusDirty = false;
let statusAccessDenied = false;
const listeners = new Set<() => void>();

function notifyStatusListeners() {
  listeners.forEach((listener) => listener());
}

export async function refreshReportStatus() {
  if (statusLoading) {
    statusDirty = true;
    return;
  }
  statusLoading = true;
  try {
    do {
      statusDirty = false;
      try {
        status = await readAnswer<ReportStatus>(
          await fetch(BASE_PATH, {
            cache: "no-store",
            signal: dashboardReadSignal(),
          }),
        );
        statusAccessDenied = false;
      } catch (error) {
        statusAccessDenied = isReportAccessDenied(error);
        status = { available: false };
      }
      notifyStatusListeners();
    } while (statusDirty && listeners.size && !statusAccessDenied);
  } finally {
    statusLoading = false;
  }
}

const onStatusReportChange = (event?: ReportChangeEvent) => {
  if (statusAccessDenied) return;
  if (event?.available === false) {
    if (status.available) {
      status = { available: false };
      notifyStatusListeners();
    }
    return;
  }
  void refreshReportStatus();
};

const onStatusConnect = () => {
  statusAccessDenied = false;
  void refreshReportStatus();
};

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    dashboardEvents.on("reports:changed", onStatusReportChange);
    dashboardEvents.on("connect", onStatusConnect);
    void refreshReportStatus();
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      dashboardEvents.off("reports:changed", onStatusReportChange);
      dashboardEvents.off("connect", onStatusConnect);
    }
  };
}

export function useReportStatus() {
  return useSyncExternalStore(subscribe, () => status);
}
