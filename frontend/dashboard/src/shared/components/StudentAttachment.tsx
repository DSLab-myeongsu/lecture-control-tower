import { useRef, useState } from "react";
import { Image as Picture, X } from "lucide-react";
import { dashboardMutation } from "../dashboardEvents";
import "../studentSupport.css";
export function StudentAttachment({ id }: { id: string }) {
  const box = useRef<HTMLDialogElement>(null);
  const [image, setImage] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  async function open() {
    setLoading(true);
    setError("");
    try {
      const { status, data } = await dashboardMutation<{ image: string }>(
        "attachment",
        { id },
      );
      if (status !== 200) throw Error(data.error || "화면을 열 수 없어요.");
      setImage(data.image);
      box.current?.showModal();
    } catch (e) {
      setError(e instanceof Error ? e.message : "화면을 열 수 없어요.");
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="floating-attachment">
      <button disabled={loading} type="button" onClick={() => void open()}>
        <Picture size={16} />
        {loading ? "불러오는 중" : "첨부 화면 보기"}
      </button>
      {error && <small role="alert">{error}</small>}
      <dialog ref={box} aria-label="첨부 화면" onClose={() => setImage("")}>
        <header>
          <strong>수강생 첨부 화면</strong>
          <button onClick={() => box.current?.close()}>
            <X size={18} />
            닫기
          </button>
        </header>
        {image && <img src={image} alt="수강생이 보낸 전체 화면" />}
      </dialog>
    </div>
  );
}
