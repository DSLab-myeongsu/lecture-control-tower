import { useId, useState } from "react";
import { Plus, Tag, X, Check } from "lucide-react";
import { dashboardMutation } from "../../shared/dashboardEvents";
import type { OnlineQuestion } from "../../shared/types/dashboard";

export function QuestionTags({
  question,
  availableTags,
  connected,
}: {
  question: OnlineQuestion;
  availableTags: string[];
  connected: boolean;
}) {
  const panelId = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string[]>([]);
  const [revision, setRevision] = useState(0);
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const input = search.normalize("NFKC").trim().replace(/\s+/gu, " ");
  const options = [...new Set([...availableTags, ...draft])];
  const matches = options.filter((name) =>
    name.toLocaleLowerCase().includes(input.toLocaleLowerCase()),
  );
  const canCreate =
    input &&
    !options.some(
      (name) => name.toLocaleLowerCase() === input.toLocaleLowerCase(),
    );

  function edit() {
    setDraft([...(question.tags ?? [])]);
    setRevision(question.tagRevision ?? 0);
    setSearch("");
    setError("");
    setEditing(true);
  }
  function toggle(name: string) {
    setDraft((current) =>
      current.includes(name)
        ? current.filter((tag) => tag !== name)
        : current.length < 10
          ? [...current, name]
          : current,
    );
  }
  async function save() {
    if (saving || !connected) return;
    setSaving(true);
    setError("");
    try {
      const result = await dashboardMutation("questions/tags", {
        id: question.id,
        tags: draft,
        expectedRevision: revision,
      });
      if (result.status !== 200)
        throw Error(result.data.error || "태그를 저장하지 못했습니다.");
      setEditing(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "태그 저장 실패");
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="lct-question-tags">
      {!!question.tags?.length && (
        <ul className="lct-tag-chips" aria-label="질문 태그">
          {question.tags.map((name) => (
            <li key={name}>{name}</li>
          ))}
        </ul>
      )}
      <button
        type="button"
        className="lct-tag-edit"
        disabled={!connected || saving}
        aria-expanded={editing}
        aria-controls={panelId}
        onClick={() => (editing ? setEditing(false) : edit())}
      >
        <Tag size={14} /> {question.tags?.length ? "태그 편집" : "태그 추가"}
      </button>
      {editing && (
        <section
          id={panelId}
          className="lct-tag-picker"
          aria-label="질문 태그 편집"
        >
          <input
            aria-label="태그 검색 또는 새로 만들기"
            placeholder="태그 검색 또는 새로 만들기"
            maxLength={40}
            value={search}
            disabled={saving}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              // 한글 조합을 확정하는 Enter는 태그 선택으로 처리하지 않는다.
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape" && !saving) setEditing(false);
              if (event.key === "Enter") {
                event.preventDefault();
                const name = input
                  ? canCreate
                    ? input
                    : matches[0]
                  : undefined;
                if (name && !saving && connected) {
                  toggle(name);
                  setSearch("");
                }
              }
            }}
          />
          {!!draft.length && (
            <div
              className="lct-tag-chips lct-tag-draft"
              aria-label="선택한 태그"
            >
              {draft.map((name) => (
                <button
                  type="button"
                  key={name}
                  disabled={saving}
                  onClick={() => toggle(name)}
                  aria-label={`${name} 태그 해제`}
                >
                  {name}
                  <X size={12} />
                </button>
              ))}
            </div>
          )}
          <div className="lct-tag-options" aria-label="기존 태그 선택">
            {matches.map((name) => (
              <button
                key={name}
                type="button"
                className="lct-tag-option"
                aria-pressed={draft.includes(name)}
                disabled={
                  saving || (!draft.includes(name) && draft.length >= 10)
                }
                onClick={() => toggle(name)}
              >
                {draft.includes(name) && <Check size={13} />}
                <span>{name}</span>
              </button>
            ))}
            {canCreate && (
              <button
                type="button"
                disabled={saving || draft.length >= 10}
                onClick={() => {
                  toggle(input);
                  setSearch("");
                }}
              >
                <Plus size={14} /> ‘{input}’ 만들기
              </button>
            )}
            {!matches.length && !canCreate && (
              <small>태그 이름을 입력해서 새로 만들 수 있습니다.</small>
            )}
          </div>
          <div className="lct-tag-picker-actions">
            <small>{draft.length} / 10개 선택</small>
            <button
              type="button"
              disabled={saving}
              onClick={() => setEditing(false)}
            >
              취소
            </button>
            <button
              type="button"
              disabled={saving || !connected}
              onClick={() => void save()}
            >
              {saving ? "저장 중" : "적용"}
            </button>
          </div>
          {error && (
            <p className="lct-question-error" role="alert">
              {error}
            </p>
          )}
        </section>
      )}
    </div>
  );
}
