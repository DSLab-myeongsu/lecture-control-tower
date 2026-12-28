import { runAnalysisJob } from "./analysisJobTransport";

export interface AnalysisResult {
  snapshotId: string;
  analysisId?: string;
  analyzedAt?: string;
  errorType?: string;
  estimatedCause: string | null;
  reasoning: string;
  solution?: string;
  additionalData: string[];
  truncated: boolean;
  validationStatus?: string;
}

interface BudgetWarning {
  code: "AI_INPUT_TOKEN_LIMIT_EXCEEDED";
  inputTokens: number;
  maxInputTokens: number;
  cumulativeInputTokens: number;
  projectedTotalInputTokens: number;
  maxTotalInputTokens: number;
  exceedsRequest: boolean;
  exceedsTotal: boolean;
  round: number;
  stage?: "analysis" | "verification";
  attempt: number;
  expiresAt: number;
  countingMethod: string;
  model: string;
  inputCostUsd: number | null;
  estimatedCostUsd: number | null;
  estimatedOutputTokens: number;
  confirmationToken: string;
}

interface AnalysisJobState {
  result: AnalysisResult | null;
  action: "run" | "read" | null;
  error: string;
  refreshRequested: boolean;
  warning: BudgetWarning | null;
}

interface AnalysisJobEntry extends AnalysisJobState {
  controller: AbortController | null;
  pendingToken: string | null;
}

const EMPTY_STATE: AnalysisJobState = Object.freeze({
  result: null,
  action: null,
  error: "",
  refreshRequested: false,
  warning: null,
});

const MAX_ANALYSIS_JOB_ENTRIES = 100;
const entries = new Map<string, AnalysisJobEntry>();
const listeners = new Map<string, Set<() => void>>();

function pruneIdleEntries() {
  if (entries.size <= MAX_ANALYSIS_JOB_ENTRIES) return;
  for (const [key, entry] of entries) {
    if (entries.size <= MAX_ANALYSIS_JOB_ENTRIES) break;
    if (entry.controller || entry.pendingToken || listeners.get(key)?.size)
      continue;
    entries.delete(key);
    snapshotCache.delete(key);
  }
}

function jobKey(seatId: string, snapshotId: string) {
  return `${seatId}\0${snapshotId}`;
}

function getOrCreateEntry(key: string): AnalysisJobEntry {
  let entry = entries.get(key);
  if (!entry) {
    entry = {
      result: null,
      action: null,
      error: "",
      refreshRequested: false,
      warning: null,
      controller: null,
      pendingToken: null,
    };
    entries.set(key, entry);
    pruneIdleEntries();
  }
  return entry;
}

function emit(key: string) {
  const entry = entries.get(key);
  if (entry) {
    // useSyncExternalStore가 변경을 감지할 수 있도록 스냅샷 객체를 새로 만든다.
    snapshotCache.set(key, {
      result: entry.result,
      action: entry.action,
      error: entry.error,
      refreshRequested: entry.refreshRequested,
      warning: entry.warning,
    });
  } else {
    snapshotCache.delete(key);
  }
  const keyListeners = listeners.get(key);
  if (!keyListeners) return;
  for (const listener of keyListeners) listener();
}

const snapshotCache = new Map<string, AnalysisJobState>();

export function getAnalysisJobState(
  seatId: string,
  snapshotId: string,
): AnalysisJobState {
  const key = jobKey(seatId, snapshotId);
  return snapshotCache.get(key) ?? EMPTY_STATE;
}

export function subscribeAnalysisJob(
  seatId: string,
  snapshotId: string,
  listener: () => void,
) {
  const key = jobKey(seatId, snapshotId);
  let keyListeners = listeners.get(key);
  if (!keyListeners) {
    keyListeners = new Set();
    listeners.set(key, keyListeners);
  }
  keyListeners.add(listener);
  return () => {
    keyListeners?.delete(listener);
    if (keyListeners && keyListeners.size === 0) listeners.delete(key);
  };
}

function discardPendingApproval(
  seatId: string,
  snapshotId: string,
  entry: AnalysisJobEntry,
) {
  const confirmationToken = entry.pendingToken;
  entry.pendingToken = null;
  if (!confirmationToken) return;
  void fetch("/api/dashboard/error-analysis/cancel", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ seatId, snapshotId, confirmationToken }),
    redirect: "error",
    keepalive: true,
  }).catch(() => {});
}

export function setAnalysisResult(
  seatId: string,
  snapshotId: string,
  result: AnalysisResult | null,
) {
  const key = jobKey(seatId, snapshotId);
  const entry = getOrCreateEntry(key);
  entry.result = result;
  emit(key);
}

export function setAnalysisError(
  seatId: string,
  snapshotId: string,
  error: string,
) {
  const key = jobKey(seatId, snapshotId);
  const entry = getOrCreateEntry(key);
  entry.error = error;
  emit(key);
}

export function cancelAnalysisJob(seatId: string, snapshotId: string) {
  const key = jobKey(seatId, snapshotId);
  const entry = entries.get(key);
  if (!entry) return;
  entry.controller?.abort();
  entry.controller = null;
  entry.action = null;
  discardPendingApproval(seatId, snapshotId, entry);
  entry.warning = null;
  emit(key);
}

export function clearAnalysisJobOnRevokedConsent(
  seatId: string,
  snapshotId: string,
) {
  const key = jobKey(seatId, snapshotId);
  const entry = entries.get(key);
  if (!entry) return;
  entry.controller?.abort();
  entry.controller = null;
  entry.action = null;
  discardPendingApproval(seatId, snapshotId, entry);
  entry.warning = null;
  entry.result = null;
  entry.error = "";
  emit(key);
}

interface StartAnalysisOptions {
  seatId: string;
  snapshotId: string;
  action: "run" | "read";
  confirmationToken?: string;
  refresh?: boolean;
}

// 컴포넌트 언마운트/화면 전환과 분리된 컨트롤러로 진단을 실행한다.
export async function startAnalysisJob({
  seatId,
  snapshotId,
  action,
  confirmationToken,
  refresh = false,
}: StartAnalysisOptions) {
  const key = jobKey(seatId, snapshotId);
  const entry = getOrCreateEntry(key);
  if (entry.controller) return;

  const controller = new AbortController();
  entry.controller = controller;
  entry.action = action;
  entry.refreshRequested = refresh;
  entry.warning = null;
  entry.pendingToken = null;
  entry.error = "";
  emit(key);

  try {
    const endpoint = "/api/dashboard/error-analysis";
    const { response, data } =
      action === "read"
        ? await fetch(
            `${endpoint}?${new URLSearchParams({ seatId, snapshotId })}`,
            {
              cache: "no-store",
              redirect: "error",
              signal: AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(10_000),
              ]),
            },
          ).then(async (response) => ({
            response,
            data: await response.json().catch(() => null),
          }))
        : await runAnalysisJob(
            { seatId, snapshotId, confirmationToken, refresh },
            controller.signal,
          );

    if (controller.signal.aborted || entry.controller !== controller) return;

    if (
      response.status === 409 &&
      data?.code === "AI_INPUT_TOKEN_LIMIT_EXCEEDED"
    ) {
      entry.pendingToken = data.confirmationToken;
      entry.warning = data;
      return;
    }
    if (!response.ok) throw new Error(data?.error || "AI 분석 실패");
    if (!data || data.snapshotId !== snapshotId)
      throw new Error("분석 대상이 변경되었습니다.");
    entry.result = data;
  } catch (error) {
    if (!controller.signal.aborted && entry.controller === controller) {
      entry.error =
        error instanceof Error ? error.message : "AI 분석에 실패했습니다.";
    }
  } finally {
    if (entry.controller === controller) {
      entry.controller = null;
      entry.action = null;
      emit(key);
    }
  }
}

export function confirmAnalysisWarning(seatId: string, snapshotId: string) {
  const key = jobKey(seatId, snapshotId);
  const entry = entries.get(key);
  if (!entry?.warning || entry.controller) return;
  const confirmationToken =
    entry.pendingToken ?? entry.warning.confirmationToken;
  const refresh = entry.refreshRequested;
  entry.pendingToken = null;
  entry.warning = null;
  emit(key);
  void startAnalysisJob({
    seatId,
    snapshotId,
    action: "run",
    confirmationToken,
    refresh,
  });
}

export function cancelAnalysisWarning(seatId: string, snapshotId: string) {
  const key = jobKey(seatId, snapshotId);
  const entry = entries.get(key);
  if (!entry) return;
  discardPendingApproval(seatId, snapshotId, entry);
  entry.warning = null;
  emit(key);
}
