import { useEffect, useRef, useState } from "react";
import { Image as Picture, X } from "lucide-react";
import { dashboardMutation } from "../dashboardEvents";
import "../studentSupport.css";
import type { HelpRequest } from "../types/dashboard";
export function CaptureLabelSummary({ request }: { request: HelpRequest }) {
  if (!request.errorType && !request.captureNote) return null;
  return (
    <dl className="capture-label-summary">
      {request.errorType && (
        <div>
          <dt>오류 유형</dt>
          <dd>{request.errorType}</dd>
        </div>
      )}
      {request.captureNote && (
        <div>
          <dt>비고</dt>
          <dd>{request.captureNote}</dd>
        </div>
      )}
    </dl>
  );
}

export function StudentAttachment({
  id,
  attachmentPath,
  lectureName,
  request,
  runId,
}: {
  id: string;
  attachmentPath?: string;
  lectureName?: string;
  request?: HelpRequest;
  runId?: string;
}) {
  const box = useRef<HTMLDialogElement>(null);
  const openController = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      openController.current?.abort();
      openController.current = null;
    },
    [],
  );
  const [image, setImage] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [errorType, setErrorType] = useState("");
  const [captureNote, setCaptureNote] = useState("");
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [labelError, setLabelError] = useState("");
  async function saveLabel() {
    setSaving(true);
    setLabelError("");
    try {
      const result = await dashboardMutation<{ request: HelpRequest }>(
        "help-requests/label",
        { id, runId, expectedRevision: revision, errorType, captureNote },
      );
      if (result.status !== 200)
        throw Error(result.data.error || "라벨을 저장할 수 없습니다.");
      setRevision(result.data.request.labelRevision ?? 0);
      box.current?.close();
    } catch (error) {
      setLabelError(
        error instanceof Error ? error.message : "라벨을 저장할 수 없습니다.",
      );
    } finally {
      setSaving(false);
    }
  }
  async function open() {
    openController.current?.abort();
    const controller = new AbortController();
    openController.current = controller;
    setLoading(true);
    setError("");
    try {
      const { status, data } = await dashboardMutation<{ image: string }>(
        "attachment",
        {
          id,
          ...(attachmentPath ? { path: attachmentPath } : {}),
          ...(runId ? { runId } : {}),
          ...(lectureName ? { lectureName } : {}),
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      if (status !== 200) throw Error(data.error || "화면을 열 수 없어요.");
      setImage(data.image);
      setErrorType(request?.errorType ?? "");
      setCaptureNote(request?.captureNote ?? "");
      setRevision(request?.labelRevision ?? 0);
      setLabelError("");
      box.current?.showModal();
    } catch (e) {
      if (controller.signal.aborted) return;
      setError(e instanceof Error ? e.message : "화면을 열 수 없어요.");
    } finally {
      if (openController.current === controller) {
        openController.current = null;
        setLoading(false);
      }
    }
  }
  return (
    <div className="floating-attachment">
      <button disabled={loading} type="button" onClick={() => void open()}>
        <Picture size={16} />
        {loading ? "불러오는 중" : "첨부 화면 보기"}
      </button>
      {request && <CaptureLabelSummary request={request} />}
      {error && <small role="alert">{error}</small>}
      <dialog ref={box} aria-label="첨부 화면" onClose={() => setImage("")}>
        <header>
          <strong>수강생 첨부 화면</strong>
          <button type="button" onClick={() => box.current?.close()}>
            <X size={18} />
            닫기
          </button>
        </header>
        <div
          className={`capture-preview-layout${request ? " has-label-form" : ""}`}
        >
          {image && <img src={image} alt="수강생이 보낸 화면" />}
          {request && (
            <form
              className="capture-label-form"
              onSubmit={(event) => {
                event.preventDefault();
                void saveLabel();
              }}
            >
              <div className="capture-label-fields">
                <label>
                  <span>오류 유형</span>
                  <input
                    value={errorType}
                    maxLength={300}
                    onChange={(event) => setErrorType(event.target.value)}
                  />
                </label>
                <label>
                  <span>비고</span>
                  <textarea
                    rows={2}
                    value={captureNote}
                    maxLength={1000}
                    onChange={(event) => setCaptureNote(event.target.value)}
                  />
                </label>
              </div>
              <div className="capture-label-actions">
                {labelError && <small role="alert">{labelError}</small>}
                <button type="submit" disabled={saving}>
                  {saving ? "저장 중" : "라벨 저장"}
                </button>
              </div>
            </form>
          )}
        </div>
      </dialog>
    </div>
  );
}
