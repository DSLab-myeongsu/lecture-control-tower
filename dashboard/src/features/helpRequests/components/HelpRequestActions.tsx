import { dashboardMutation } from "../../../shared/dashboardEvents";
import {
  ArrowRight,
  CheckCircle2,
  LoaderCircle,
  PencilLine,
  RotateCcw,
} from "lucide-react";
import { useState } from "react";
import type { HelpRequest } from "../../../shared/types/dashboard";

interface Props {
  request: HelpRequest;
  disabled: boolean;
  canStart?: boolean;
  runId?: string;
}

export default function HelpRequestActions({
  request,
  disabled,
  canStart = true,
  runId,
}: Props) {
  const [formMode, setFormMode] = useState<"complete" | "record" | null>(null);
  const isEditing =
    formMode === (request.status === "completed" ? "record" : "complete");
  const [errorRelated, setErrorRelated] = useState("");
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [draftRevision, setDraftRevision] = useState(request.revision);
  const [error, setError] = useState("");

  const hasSavedRecord =
    request.errorRelated !== null ||
    Boolean(request.reason.trim() || request.notes.trim());
  const hasDraft =
    errorRelated !== "" || Boolean(reason.trim() || notes.trim());

  function openForm() {
    setDraftRevision(request.revision);
    setErrorRelated(
      request.errorRelated === null ? "" : request.errorRelated ? "yes" : "no",
    );
    setReason(request.reason);
    setNotes(request.notes);
    setError("");
    setFormMode(request.status === "completed" ? "record" : "complete");
  }

  async function update(action: "start" | "requeue" | "complete" | "record") {
    if (disabled || busy || (action === "start" && !canStart)) return;
    setBusy(true);
    setError("");
    try {
      const response = await dashboardMutation(`help-requests/${action}`, {
        id: request.id,
        runId,
        expectedRevision:
          action === "complete" || action === "record"
            ? draftRevision
            : request.revision,
        ...((action === "complete" || action === "record") && {
          errorRelated: errorRelated === "" ? null : errorRelated === "yes",
          reason,
          notes,
        }),
      });
      if (response.status < 200 || response.status >= 300)
        throw new Error(response.data.error || "처리하지 못했습니다.");

      setFormMode(null);
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "서버에 연결할 수 없습니다.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="lct-help-actions">
      <div className="lct-actions">
        {request.status === "pending" && (
          <button
            type="button"
            className="lct-help-start"
            disabled={disabled || busy || !canStart}
            onClick={() => void update("start")}
          >
            {busy ? (
              <LoaderCircle
                size={16}
                className="lct-help-spinner"
                aria-hidden="true"
              />
            ) : (
              <ArrowRight size={16} aria-hidden="true" />
            )}{" "}
            {busy ? "처리 중" : "지원 시작"}
          </button>
        )}
        {request.status === "in_progress" && !isEditing && (
          <button
            type="button"
            className="lct-help-complete"
            disabled={disabled || busy}
            onClick={openForm}
          >
            <CheckCircle2 size={16} /> 지원 완료
          </button>
        )}
        {request.status === "in_progress" && !isEditing && (
          <button
            type="button"
            disabled={disabled || busy}
            onClick={() => {
              if (
                window.confirm(
                  "지원을 중단하고 다시 지원 대기 상태로 전환하시겠습니까?",
                )
              )
                void update("requeue");
            }}
          >
            <RotateCcw size={15} aria-hidden="true" /> 지원 대기로 전환
          </button>
        )}
        {request.status === "completed" && !isEditing && (
          <button type="button" disabled={disabled || busy} onClick={openForm}>
            <PencilLine size={15} aria-hidden="true" />{" "}
            {hasSavedRecord ? "지원 기록 수정" : "지원 기록 작성"}
          </button>
        )}
      </div>
      {request.status === "pending" && !canStart && (
        <p className="lct-help-error" role="status">
          수강생의 재접속을 기다리는 중입니다.
        </p>
      )}
      {request.status !== "pending" && isEditing && (
        <form
          className="lct-help-form"
          onSubmit={(event) => {
            event.preventDefault();
            void update(request.status === "completed" ? "record" : "complete");
          }}
        >
          <strong>지원 완료 기록 (모두 선택 사항)</strong>
          {draftRevision !== request.revision && (
            <p className="lct-help-error" role="alert">
              다른 조교가 기록을 변경했습니다. 입력 내용을 확인한 뒤 취소하고
              최신 기록을 다시 여세요.
            </p>
          )}
          <label>
            오류 발생과 관련된 호출인가요?
            <select
              value={errorRelated}
              onChange={(event) => setErrorRelated(event.target.value)}
            >
              <option value="">미기록</option>
              <option value="yes">예</option>
              <option value="no">아니오</option>
            </select>
          </label>
          <label>
            기타 호출 사유
            <input
              value={reason}
              maxLength={300}
              onChange={(event) => setReason(event.target.value)}
              placeholder="호출 사유 입력"
            />
          </label>
          <label>
            특이사항
            <textarea
              value={notes}
              maxLength={1000}
              rows={3}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="지원 내용 및 특이사항 입력"
            />
          </label>
          <div className="lct-actions">
            <button
              type="submit"
              className="lct-help-complete"
              disabled={disabled || busy || draftRevision !== request.revision}
            >
              {busy ? (
                <LoaderCircle
                  size={16}
                  className="lct-help-spinner"
                  aria-hidden="true"
                />
              ) : (
                <CheckCircle2 size={16} aria-hidden="true" />
              )}{" "}
              {busy
                ? "저장 중"
                : request.status === "completed"
                  ? "기록 저장"
                  : hasDraft
                    ? "지원 완료 확정"
                    : "나중에 작성"}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setFormMode(null)}
            >
              취소
            </button>
          </div>
        </form>
      )}
      {error && (
        <p className="lct-help-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
