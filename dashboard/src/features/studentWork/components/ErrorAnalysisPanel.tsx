import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  AlertCircle,
  Eye,
  Info,
  Loader2,
  Sparkles,
  Wrench,
  Search,
  Clock,
} from "lucide-react";
import type { WorkSnapshot } from "../../../shared/types/dashboard";
import {
  cancelAnalysisJob,
  cancelAnalysisWarning,
  clearAnalysisJobOnRevokedConsent,
  confirmAnalysisWarning,
  getAnalysisJobState,
  setAnalysisError,
  setAnalysisResult,
  startAnalysisJob,
  subscribeAnalysisJob,
  type AnalysisResult,
} from "../utils/analysisJobStore";
import { getAnalysisPresentation } from "../utils/analysisPresentation";

const formatTokens = (value: number) => value.toLocaleString("ko-KR");
const formatCost = (value: number | null) =>
  value === null
    ? "가격 정보 없음 (산정 불가)"
    : value > 0 && value < 0.000001
      ? "US$0.000001 미만"
      : `US$${value.toLocaleString("en-US", { maximumFractionDigits: 6, minimumFractionDigits: 4 })}`;

interface Props {
  seatId: string;
  snapshot: WorkSnapshot;
  configured: boolean;
  canDiagnose: boolean;
  allowed: boolean;
  aiAccessLoaded?: boolean;
  hasSavedResult: boolean;
  resultVersion?: string;
  onResultAvailable: (snapshotId: string, version: string) => void;
}

export default function ErrorAnalysisPanel({
  seatId,
  snapshot,
  configured,
  canDiagnose,
  allowed,
  aiAccessLoaded = true,
  hasSavedResult,
  resultVersion,
  onResultAvailable,
}: Props) {
  const subscribe = useCallback(
    (listener: () => void) =>
      subscribeAnalysisJob(seatId, snapshot.id, listener),
    [seatId, snapshot.id],
  );
  const getSnapshot = useCallback(
    () => getAnalysisJobState(seatId, snapshot.id),
    [seatId, snapshot.id],
  );
  const { result, action, error, warning } = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getSnapshot,
  );
  const warningDialog = useRef<HTMLDialogElement>(null);
  const lastReportedVersion = useRef<string>("");

  // 서버에서 공유 동의 철회가 확정된 경우에만 진행 중인 진단과 결과를 제거한다.
  useEffect(() => {
    if (aiAccessLoaded && !allowed) {
      clearAnalysisJobOnRevokedConsent(seatId, snapshot.id);
      warningDialog.current?.close();
    }
  }, [aiAccessLoaded, allowed, seatId, snapshot.id]);

  // 확인창의 내용이 렌더링된 다음 열어 제목과 취소 버튼에 접근할 수 있게 한다.
  useEffect(() => {
    const dialog = warningDialog.current;
    if (warning && allowed && canDiagnose && dialog && !dialog.open) {
      dialog.showModal();
    } else if ((!warning || !allowed || !canDiagnose) && dialog?.open) {
      dialog.close();
    }
  }, [warning, allowed, canDiagnose]);

  const busy = action !== null;
  const visibleResult =
    allowed && result && result.snapshotId === snapshot.id ? result : null;
  const hasExistingResult = hasSavedResult || visibleResult !== null;
  const displayedVersion =
    visibleResult?.analysisId ?? visibleResult?.analyzedAt ?? "";
  const staleResult = Boolean(
    visibleResult && resultVersion && displayedVersion !== resultVersion,
  );
  const activeResult = hasExistingResult && !staleResult ? visibleResult : null;

  // 다른 화면에서 돌아왔을 때 완료된 진단 결과를 상위 상태 및 이력 목록에도 반영한다.
  useEffect(() => {
    if (!allowed || !visibleResult || !displayedVersion) return;
    if (lastReportedVersion.current === displayedVersion) return;
    if (resultVersion === displayedVersion) {
      lastReportedVersion.current = displayedVersion;
      return;
    }
    lastReportedVersion.current = displayedVersion;
    onResultAvailable(snapshot.id, displayedVersion);
  }, [
    allowed,
    visibleResult,
    displayedVersion,
    resultVersion,
    snapshot.id,
    onResultAvailable,
  ]);

  useEffect(() => {
    if (!allowed || !hasSavedResult || !staleResult || action !== null) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ seatId, snapshotId: snapshot.id });
    void fetch(`/api/dashboard/error-analysis?${query}`, {
      cache: "no-store",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    })
      .then(async (response) => {
        if (!response.ok) throw Error("분석 결과 조회 실패");
        const latest: AnalysisResult = await response.json();
        if (!controller.signal.aborted && latest.snapshotId === snapshot.id)
          setAnalysisResult(seatId, snapshot.id, latest);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setAnalysisError(seatId, snapshot.id, "분석 결과 조회 실패");
      });
    return () => controller.abort();
  }, [
    allowed,
    hasSavedResult,
    staleResult,
    resultVersion,
    action,
    seatId,
    snapshot.id,
  ]);

  const presentation = activeResult
    ? getAnalysisPresentation(activeResult)
    : null;
  const disabled =
    !allowed || busy || (!hasExistingResult && (!configured || !canDiagnose));

  function analyze(refresh = false) {
    if (disabled || (refresh && (!configured || !canDiagnose))) return;
    const nextAction = hasExistingResult && !refresh ? "read" : "run";
    void startAnalysisJob({
      seatId,
      snapshotId: snapshot.id,
      action: nextAction,
      refresh,
    });
  }

  function cancelWarning() {
    warningDialog.current?.close();
    cancelAnalysisWarning(seatId, snapshot.id);
  }

  function confirmWarning() {
    if (!warning || !allowed || !canDiagnose || busy) return;
    warningDialog.current?.close();
    confirmAnalysisWarning(seatId, snapshot.id);
  }

  const unavailableMessage = !allowed
    ? "이 작업 상태는 외부 AI 분석 공유에 동의하지 않았습니다."
    : !canDiagnose && !hasExistingResult && !busy
      ? "현재 실습 상태에 오류가 있을 때만 진단할 수 있습니다."
      : !configured && !hasExistingResult && !busy
        ? "서버에 OpenRouter API 키와 모델을 설정하세요."
        : "";

  return (
    <section
      className="lct-work-card lct-ai-analysis"
      aria-label="AI 오류 원인 분석"
    >
      <div className="lct-work-card-heading">
        <h4>
          <Sparkles size={17} /> AI 오류 원인 분석
        </h4>
        <div className="lct-actions">
          <button
            className="primary"
            type="button"
            disabled={disabled}
            onClick={() => analyze()}
          >
            {busy ? (
              <Loader2
                size={15}
                className="lct-ai-spinner"
                aria-hidden="true"
              />
            ) : hasExistingResult ? (
              <Eye size={15} aria-hidden="true" />
            ) : (
              <Sparkles size={15} aria-hidden="true" />
            )}
            {action === "read"
              ? "결과 불러오는 중…"
              : action === "run"
                ? "진단 중…"
                : hasExistingResult
                  ? "기존 AI 진단 결과 보기"
                  : "오류 원인 진단"}
          </button>
          {hasExistingResult &&
            configured &&
            allowed &&
            canDiagnose &&
            !busy && (
              <button type="button" onClick={() => analyze(true)}>
                다시 분석
              </button>
            )}
          {busy && (
            <button
              type="button"
              onClick={() => cancelAnalysisJob(seatId, snapshot.id)}
            >
              취소
            </button>
          )}
        </div>
      </div>
      <dialog
        ref={warningDialog}
        className="lct-budget-dialog"
        aria-labelledby="lct-budget-title"
        onCancel={(event) => {
          event.preventDefault();
          cancelWarning();
        }}
      >
        {warning && (
          <>
            <h3 id="lct-budget-title">
              <AlertCircle size={20} /> 입력 토큰 제한 초과
            </h3>
            <p>
              {warning.exceedsRequest && warning.exceedsTotal
                ? "요청별 및 누적 입력 한도"
                : warning.exceedsTotal
                  ? "누적 입력 한도"
                  : "요청별 입력 한도"}
              를 초과했습니다.{" "}
              {warning.stage === "verification"
                ? "추정 원인 검증 단계"
                : `${warning.round}번째 분석 단계`}
              의 {warning.attempt}번째 요청부터 이어갈까요? 이전 호출은 반복하지
              않습니다. 승인 대기 시간은 최대 5분입니다.
            </p>
            <dl className="lct-budget-details">
              <div>
                <dt>현재 입력 토큰 수 (추정)</dt>
                <dd>{formatTokens(warning.inputTokens)}</dd>
              </div>
              <div>
                <dt>요청별 최대 입력 토큰 수</dt>
                <dd>{formatTokens(warning.maxInputTokens)}</dd>
              </div>
              <div>
                <dt>현재까지 누적 입력 (추정)</dt>
                <dd>{formatTokens(warning.cumulativeInputTokens)}</dd>
              </div>
              <div>
                <dt>이번 요청 포함 누적 (추정)</dt>
                <dd>{formatTokens(warning.projectedTotalInputTokens)}</dd>
              </div>
              <div>
                <dt>분석 누적 최대 입력 토큰 수</dt>
                <dd>{formatTokens(warning.maxTotalInputTokens)}</dd>
              </div>
              <div>
                <dt>예상 입력 비용</dt>
                <dd>{formatCost(warning.inputCostUsd)}</dd>
              </div>
              <div>
                <dt>예상 호출 비용</dt>
                <dd>{formatCost(warning.estimatedCostUsd)}</dd>
              </div>
            </dl>
            <p className="lct-budget-caption">
              모델: {warning.model} · 요청별 최대 출력{" "}
              {formatTokens(warning.estimatedOutputTokens)} 토큰 기준.{" "}
              {warning.countingMethod === "model_tokenizer_estimate"
                ? "모델 토크나이저 및 메시지 오버헤드 추정"
                : warning.countingMethod === "reference_tokenizer_estimate"
                  ? "참고용 토크나이저 추정"
                  : "토크나이저 미설치/실패로 UTF-8 바이트 기반 보수적 추정"}
              . 실제 제공업체의 토큰 수·가격·출력 길이에 따라 비용이 달라질 수
              있습니다.
            </p>
            {!allowed && (
              <p role="alert" className="lct-budget-error">
                수강생 공유 동의가 변경되었습니다.
              </p>
            )}
            <div className="lct-budget-actions">
              <button type="button" autoFocus onClick={cancelWarning}>
                취소
              </button>
              <button
                type="button"
                className="primary"
                disabled={!allowed || !canDiagnose || busy}
                onClick={confirmWarning}
              >
                승인 후 계속
              </button>
            </div>
          </>
        )}
      </dialog>
      <div className="lct-ai-content" aria-busy={busy}>
        {unavailableMessage ? (
          <div className="lct-ai-notice">
            <Info size={16} aria-hidden="true" />
            <span>{unavailableMessage}</span>
          </div>
        ) : (
          <>
            {!activeResult && !busy && !error && (
              <div className="lct-ai-empty">
                <span className="lct-ai-empty-icon">
                  <Sparkles size={21} aria-hidden="true" />
                </span>
                <div>
                  {hasExistingResult ? (
                    <>
                      <strong>기존 AI 진단 결과가 있습니다</strong>
                      <p>
                        새로운 AI 호출 없이 저장된 진단 결과를 확인할 수
                        있습니다.
                      </p>
                    </>
                  ) : (
                    <>
                      <strong>수강생의 오류를 분석해 보세요</strong>
                      <p>
                        오류 메시지와 실행 기록, 관련 코드를 바탕으로 추정
                        원인과 근거를 확인합니다.
                      </p>
                    </>
                  )}
                </div>
              </div>
            )}
            {busy && (
              <div className="lct-ai-loading" role="status">
                <Loader2
                  size={19}
                  className="lct-ai-spinner"
                  aria-hidden="true"
                />
                <div>
                  {action === "read" ? (
                    <>
                      <strong>기존 진단 결과 불러오는 중</strong>
                      <p>저장된 진단 결과를 조회하고 있습니다.</p>
                    </>
                  ) : (
                    <>
                      <strong>오류 원인 분석 중</strong>
                      <p>
                        진단 시작 시 확보한 작업 정보와 동적으로 선택한 Tool의
                        현재 조회 결과를 분석하고 있습니다.
                      </p>
                    </>
                  )}
                </div>
              </div>
            )}
            {error && (
              <div className="lct-ai-notice lct-ai-notice-error" role="alert">
                <AlertCircle size={16} aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}
            {presentation && (
              <div
                className={`lct-ai-result lct-ai-result--${presentation.kind}`}
                aria-live="polite"
              >
                <div className="lct-ai-result-header">
                  <span className="lct-ai-result-type">
                    <AlertCircle size={15} aria-hidden="true" />
                    {presentation.kind === "estimated"
                      ? ((
                          {
                            syntax: "문법 오류",
                            type: "타입 오류",
                            reference: "참조 오류",
                            dependency: "의존성 오류",
                            configuration: "설정 오류",
                            io: "입출력 오류",
                            permission: "권한 오류",
                            network: "네트워크 오류",
                            resource: "자원 오류",
                            logic: "논리 오류",
                            runtime: "실행 오류",
                            unknown: "미분류",
                          } as Record<string, string>
                        )[activeResult?.errorType ?? "unknown"] ?? "미분류")
                      : "원인 추정 불가"}
                  </span>
                  {activeResult?.analyzedAt &&
                    Number.isFinite(Date.parse(activeResult.analyzedAt)) && (
                      <time dateTime={activeResult.analyzedAt}>
                        <Clock size={14} aria-hidden="true" />
                        {new Date(activeResult.analyzedAt).toLocaleString(
                          "ko-KR",
                        )}
                      </time>
                    )}
                </div>
                {presentation.kind === "estimated" ? (
                  <>
                    <dl className="lct-ai-summary">
                      <div className="lct-ai-cause">
                        <dt>
                          <Search size={16} aria-hidden="true" /> 추정 오류 원인
                        </dt>
                        <dd>{presentation.cause}</dd>
                      </div>
                      <div className="lct-ai-detail">
                        <dt>
                          <Wrench size={16} aria-hidden="true" /> 해결 방법
                        </dt>
                        <dd>{presentation.solution}</dd>
                      </div>
                    </dl>
                    {presentation.warning && (
                      <div
                        className="lct-ai-notice lct-ai-notice-error"
                        role="alert"
                      >
                        <AlertCircle size={16} aria-hidden="true" />
                        <span>{presentation.warning}</span>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="lct-ai-notice" role="status">
                    <Info size={16} aria-hidden="true" />
                    <span>{presentation.message}</span>
                  </div>
                )}
              </div>
            )}
            {hasExistingResult && (
              <p className="lct-ai-disclosure">
                기존 결과 조회에는 추가 API 비용이 발생하지 않으며, 다시
                분석하면 새 API 비용이 발생할 수 있습니다.
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
