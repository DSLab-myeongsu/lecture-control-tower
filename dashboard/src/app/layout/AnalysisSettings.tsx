import { useEffect, useRef, useState } from "react";
import { Settings } from "lucide-react";

const endpoint = "/api/dashboard/analysis-settings";

export default function AnalysisSettings() {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const requestControllerRef = useRef<AbortController | null>(null);
  const [limit, setLimit] = useState("");
  const [totalLimit, setTotalLimit] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const abortPending = () => {
    requestControllerRef.current?.abort();
    requestControllerRef.current = null;
  };
  useEffect(() => abortPending, []);
  async function openSettings() {
    abortPending();
    const controller = new AbortController();
    requestControllerRef.current = controller;
    setLimit("");
    setTotalLimit("");
    setError("");
    setBusy(true);
    dialogRef.current?.showModal();
    try {
      const response = await fetch(endpoint, {
        cache: "no-store",
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(10_000),
        ]),
      });
      if (!response.ok) throw new Error("AI 진단 설정을 불러올 수 없습니다.");
      const data = await response.json();
      if (controller.signal.aborted) return;
      setLimit(String(data.maxInputTokens));
      setTotalLimit(String(data.maxTotalInputTokens));
    } catch (error) {
      if (controller.signal.aborted) return;
      setError(error instanceof Error ? error.message : "설정 조회 실패");
    } finally {
      if (requestControllerRef.current === controller) {
        requestControllerRef.current = null;
        setBusy(false);
      }
    }
  }
  const validLimit = (value: string) =>
    /^\d+$/.test(value) &&
    Number.isSafeInteger(Number(value)) &&
    Number(value) > 0;
  const valid =
    validLimit(limit) &&
    validLimit(totalLimit) &&
    Number(limit) <= Number(totalLimit);
  async function saveSettings() {
    if (!valid || busy) return;
    abortPending();
    const controller = new AbortController();
    requestControllerRef.current = controller;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          maxInputTokens: Number(limit),
          maxTotalInputTokens: Number(totalLimit),
        }),
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(10_000),
        ]),
      });
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) throw new Error(data.error || "설정 저장 실패");
      setLimit(String(data.maxInputTokens));
      setTotalLimit(String(data.maxTotalInputTokens));
      dialogRef.current?.close();
    } catch (error) {
      if (controller.signal.aborted) return;
      setError(error instanceof Error ? error.message : "설정 저장 실패");
    } finally {
      if (requestControllerRef.current === controller) {
        requestControllerRef.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <>
      <button
        type="button"
        className="lct-analysis-settings-button"
        onClick={() => void openSettings()}
        title="AI 진단 설정"
        aria-label="AI 진단 설정"
      >
        <Settings size={17} />
        <span>AI 진단 설정</span>
      </button>
      <dialog
        ref={dialogRef}
        className="lct-budget-dialog"
        aria-labelledby="lct-settings-title"
        onCancel={() => {
          abortPending();
          setBusy(false);
        }}
        onClose={() => {
          abortPending();
          setBusy(false);
        }}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void saveSettings();
          }}
        >
          <h3 id="lct-settings-title">AI 진단 설정</h3>
          <p>
            요청별 또는 분석 누적 입력 토큰 추정치가 설정값을 초과하면 해당
            호출의 실행 여부를 확인합니다.
          </p>
          <label htmlFor="lct-max-input-tokens">요청별 최대 입력 토큰 수</label>
          <input
            id="lct-max-input-tokens"
            type="number"
            min="1"
            max={Number.MAX_SAFE_INTEGER}
            step="1"
            required
            value={limit}
            disabled={busy}
            onChange={(event) => setLimit(event.target.value)}
          />
          <label htmlFor="lct-max-total-input-tokens">
            분석 누적 최대 입력 토큰 수
          </label>
          <input
            id="lct-max-total-input-tokens"
            type="number"
            min="1"
            max={Number.MAX_SAFE_INTEGER}
            step="1"
            required
            value={totalLimit}
            disabled={busy}
            onChange={(event) => setTotalLimit(event.target.value)}
          />
          <p className="lct-budget-caption">
            모든 수강생에 공통 적용 · 서버에 저장
          </p>
          {error && (
            <p role="alert" className="lct-budget-error">
              {error}
            </p>
          )}
          <div className="lct-budget-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => dialogRef.current?.close()}
            >
              취소
            </button>
            <button type="submit" className="primary" disabled={busy || !valid}>
              {busy ? "처리 중…" : "저장"}
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
