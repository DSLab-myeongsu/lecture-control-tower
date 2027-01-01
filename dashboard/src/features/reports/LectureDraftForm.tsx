import { useEffect, useRef, useState } from "react";
import {
  CircleCheck,
  CircleX,
  FileCheck,
  FileText,
  TriangleAlert,
} from "lucide-react";
import { Paper, Stat, StatusLabel } from "./ReportParts";
import {
  reportUrl,
  type Draft,
  type DraftField,
  type DraftItem,
  type LectureDetailData,
} from "./reportsApi";

export default function LectureDraftForm({
  lecture,
  draft,
  sending,
  edited,
  onEdit,
  onSend,
}: {
  lecture: LectureDetailData;
  draft: Draft;
  sending: boolean;
  edited: boolean;
  onEdit: (edited: boolean) => void;
  onSend: (
    action: string,
    body?: Record<string, FormDataEntryValue>,
  ) => Promise<void>;
}) {
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!edited) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [edited]);

  function submit(action: string) {
    if (!form.current) return;
    void onSend(action, {
      ...Object.fromEntries(new FormData(form.current)),
      createdAt: draft.createdAt,
    });
  }

  return (
    <form
      ref={form}
      className="lct-report-draft"
      onChange={() => onEdit(true)}
      onSubmit={(event) => {
        event.preventDefault();
        submit("save");
      }}
    >
      <DraftStats draft={draft} />
      {!draft.fits && (
        <section className="lct-card">
          <p className="lct-report-hint">
            요약이 한 쪽을 넘습니다. 그대로 승인하면 리포트의 요약이 두 쪽
            이상으로 나가고, 리포트 전체 쪽수도 그만큼 늘어납니다. 한 쪽으로
            맞추고 싶으면 문장을 줄이고 저장하세요.
          </p>
        </section>
      )}
      {draft.warnings.length > 0 && (
        <section className="lct-card lct-report-warnings">
          <h3>먼저 확인해 주세요</h3>
          <ul>
            {draft.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        </section>
      )}
      <SummarySection lecture={lecture} draft={draft} edited={edited} />
      <ItemSection lectureId={lecture.id} draft={draft} />
      <section className="lct-card lct-report-approve">
        <div>
          <h3>승인하고 적용하기</h3>
          <p>{approveText(draft)}</p>
        </div>
        <div className="lct-actions">
          <button
            type="button"
            disabled={sending}
            onClick={() => {
              if (
                window.confirm(
                  "초안을 버리시겠습니까? 등록된 강의는 그대로입니다.",
                )
              )
                void onSend("discard");
            }}
          >
            초안 버리기
          </button>
          <button type="submit" disabled={sending}>
            고친 내용 저장
          </button>
          <button
            type="button"
            className="primary"
            disabled={sending}
            onClick={() => submit("approve")}
          >
            {sending ? "처리하는 중" : "승인하고 적용하기"}
          </button>
        </div>
      </section>
    </form>
  );
}

function approveText({ diff, affected, affectedLearners, kept, cost }: Draft) {
  const names = affectedLearners.length
    ? ` (${affectedLearners.join(", ")})`
    : "";
  const parts = !diff
    ? ["승인하면 이 강의의 리포트를 만들 수 있습니다."]
    : [
        affected && `리포트 ${affected}종은 다시 만들어야 합니다${names}.`,
        kept && `나머지 ${kept}종은 요약과 쪽 번호만 고쳐서 그대로 사용합니다.`,
        !affected && !kept && "영향을 받는 리포트가 없습니다.",
      ];
  return [
    ...parts,
    cost > 0 && `초안을 만든 비용은 ${cost.toFixed(3)}달러입니다.`,
  ]
    .filter(Boolean)
    .join(" ");
}

function DraftStats({ draft }: { draft: Draft }) {
  const { diff } = draft;
  return (
    <section
      className="lct-summary lct-live-summary"
      aria-label="바뀐 내용 요약"
    >
      {diff ? (
        <>
          <Stat
            tone="pending"
            label="내용이 바뀐 쪽"
            count={diff.changed}
            unit="쪽"
            icon={FileText}
          />
          <Stat
            tone="in_progress"
            label="새로 생긴 쪽"
            count={diff.added}
            unit="쪽"
            icon={FileCheck}
          />
          <Stat
            tone="cancelled"
            label="없어진 쪽"
            count={diff.removed}
            unit="쪽"
            icon={CircleX}
          />
          <Stat
            tone="completed"
            label="번호만 바뀐 쪽"
            count={diff.shifted}
            unit="쪽"
            icon={CircleCheck}
          />
          <Stat
            tone={draft.affected ? "pending" : "completed"}
            label="다시 만들 리포트"
            count={draft.affected}
            unit="종"
            icon={draft.affected ? TriangleAlert : CircleCheck}
          />
        </>
      ) : (
        <>
          <Stat
            tone="in_progress"
            label="전체 쪽"
            count={draft.pages}
            unit="쪽"
            icon={FileText}
          />
          <Stat
            tone="completed"
            label="개념"
            count={draft.concepts}
            unit="개"
            icon={CircleCheck}
          />
          <Stat
            tone="completed"
            label="실습"
            count={draft.practices}
            unit="개"
            icon={CircleCheck}
          />
        </>
      )}
    </section>
  );
}

function SummarySection({
  lecture,
  draft,
  edited,
}: {
  lecture: LectureDetailData;
  draft: Draft;
  edited: boolean;
}) {
  const [previewing, setPreviewing] = useState(false);
  const { diff, words } = draft;
  const [tone, text] = diff
    ? ["pending", "내용 바뀜"]
    : ["in_progress", "새로 생김"];
  const changed = draft.rows.filter((row) => row.changed);
  const same = draft.rows.filter((row) => !row.changed);
  return (
    <section className="lct-card lct-report-list">
      <div className="lct-section-heading">
        <h3>1. 요약</h3>
        <span className="lct-report-hint">
          모든 수강생의 리포트 맨 앞에 그대로 나갑니다.
        </span>
      </div>
      {!changed.length && (
        <p className="lct-report-hint">바뀐 교시가 없습니다.</p>
      )}
      {changed.map((row) => (
        <article key={row.period} className={`lct-report-record ${tone}`}>
          <div className="lct-section-heading">
            <h3>
              {row.period}교시 {row.name}
            </h3>
            <StatusLabel tone={tone} text={text} />
          </div>
          {row.reason && <p>{row.reason}</p>}
          <Compare
            prefix={`row${row.period}`}
            fields={row.fields}
            withOld={Boolean(lecture.registered)}
          />
        </article>
      ))}
      {same.length > 0 && (
        <details className="lct-report-record completed">
          <summary>그대로인 교시 {same.length}개 보기</summary>
          {same.map((row) => (
            <div key={row.period}>
              <h4>
                {row.period}교시 {row.name}
              </h4>
              <Compare prefix={`row${row.period}`} fields={row.fields} />
            </div>
          ))}
        </details>
      )}
      <details
        className={`lct-report-record ${diff && !words.changed ? "completed" : tone}`}
        open={words.changed}
      >
        <summary>핵심 용어{diff && words.changed && " (바뀜)"}</summary>
        <Compare
          prefix="words"
          withOld={words.changed && Boolean(words.old)}
          fields={[
            {
              name: "all",
              label: "용어: 뜻",
              size: words.value.split("\n").length,
              value: words.value,
              old: words.old,
              differs: false,
            },
          ]}
        />
      </details>
      <details
        className="lct-report-record completed"
        onToggle={(event) => setPreviewing(event.currentTarget.open)}
      >
        <summary>리포트에 실릴 요약 보기 (저장한 내용)</summary>
        {previewing && (
          <Paper
            key={String(edited)}
            src={reportUrl("/lecture/summary.html", { lecture: lecture.id })}
            title="요약 미리보기"
          />
        )}
      </details>
    </section>
  );
}

function ItemSection({
  lectureId,
  draft,
}: {
  lectureId: string;
  draft: Draft;
}) {
  return (
    <section className="lct-card lct-report-list">
      <div className="lct-section-heading">
        <h3>2. 개념과 실습 ({draft.items.length}개)</h3>
        <span className="lct-report-hint">
          리포트를 쓸 때 AI가 읽는 내용입니다.
        </span>
      </div>
      {!draft.items.length && (
        <p className="lct-report-hint">
          바뀐 항목이 없습니다. 쪽 번호만 새 강의 자료에 맞춥니다.
        </p>
      )}
      {draft.items.map((item) => (
        <DraftItemRecord
          key={item.id}
          item={item}
          lectureId={lectureId}
          compared={Boolean(draft.diff)}
        />
      ))}
      {draft.shifted.length > 0 && (
        <details className="lct-report-record completed">
          <summary>
            쪽 번호만 바뀐 항목 {draft.shifted.length}개 (AI 비용 없음)
          </summary>
          <dl className="lct-report-pages">
            {draft.shifted.map(([title, before, after], index) => (
              <div key={index}>
                <dt>{title}</dt>
                <dd>
                  {before} → {after}
                </dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      <details className="lct-report-record cancelled">
        <summary>리포트에 쓰지 않는 쪽</summary>
        <dl className="lct-report-pages">
          {draft.excluded.map(([pages, reason], index) => (
            <div key={index}>
              <dt>{reason}</dt>
              <dd>{pages}</dd>
            </div>
          ))}
        </dl>
      </details>
    </section>
  );
}

function DraftItemRecord({
  item,
  lectureId,
  compared,
}: {
  item: DraftItem;
  lectureId: string;
  compared: boolean;
}) {
  const removed = item.kind === "removed";
  return (
    <article className={`lct-report-record ${item.tone}`}>
      <div className="lct-section-heading">
        <div>
          <h3>{item.title}</h3>
          <p>
            {item.period}교시 · {item.type} {item.id}
          </p>
        </div>
        <StatusLabel tone={item.tone} text={item.status} />
      </div>
      {item.reason && <p>{item.reason}</p>}
      {removed ? (
        <dl className="lct-report-facts">
          {item.fields
            .filter(
              ({ name, old }) =>
                old && ["summary", "skill", "pages"].includes(name),
            )
            .map((field) => (
              <div key={field.name}>
                <dt>이전 {field.label}</dt>
                <dd>{field.old}</dd>
              </div>
            ))}
        </dl>
      ) : (
        <Compare
          prefix={item.id}
          fields={item.fields}
          withOld={item.kind !== "new"}
        />
      )}
      {item.slides.length > 0 && (
        <details open={compared && item.slides.length <= 2}>
          <summary>
            강의 자료 {compared && "비교"} 보기 ({item.slides.length}쪽)
          </summary>
          <div className={`lct-report-slides ${compared ? "compared" : ""}`}>
            {item.slides.flatMap(([before, after], index) => [
              compared && (
                <Slide
                  key={`old-${index}`}
                  lectureId={lectureId}
                  which="old"
                  page={before}
                />
              ),
              <Slide
                key={`new-${index}`}
                lectureId={lectureId}
                which="new"
                page={after}
              />,
            ])}
          </div>
        </details>
      )}
      {!removed && (
        <label className="lct-report-check">
          <input
            type="checkbox"
            name={`${item.id}.${item.kind === "new" ? "drop" : "rewrite"}`}
            value="1"
            defaultChecked={item.kind !== "new" && item.rewrite}
          />
          {item.kind === "new"
            ? "잘못 정리했으면 이 항목 빼기"
            : "이 항목을 쓴 리포트를 다시 만들기"}
        </label>
      )}
    </article>
  );
}

function Compare({
  prefix,
  fields,
  withOld = false,
}: {
  prefix: string;
  fields: DraftField[];
  withOld?: boolean;
}) {
  return (
    <div className={`lct-report-compare ${withOld ? "with-old" : ""}`}>
      {withOld && (
        <div className="lct-report-compare-head">
          <span />
          <b>이전</b>
          <b>새 내용 (눌러서 고칠 수 있습니다)</b>
        </div>
      )}
      {fields.map((field) => {
        const name = `${prefix}.${field.name}`;
        return (
          <div key={name} className={field.differs ? "differs" : ""}>
            <label htmlFor={name}>
              {field.label}
              {field.differs && <em>바뀜</em>}
            </label>
            {withOld && <p>{field.old || "–"}</p>}
            <textarea
              id={name}
              name={name}
              rows={field.size}
              defaultValue={field.value}
            />
          </div>
        );
      })}
    </div>
  );
}

function Slide({
  lectureId,
  which,
  page,
}: {
  lectureId: string;
  which: "old" | "new";
  page: number | null;
}) {
  if (!page)
    return (
      <div className="lct-report-no-slide">
        {which === "old" ? "새로 생긴 쪽" : "빠진 쪽"}
      </div>
    );
  const src = reportUrl("/lecture/slide", {
    lecture: lectureId,
    which,
    page: String(page),
  });
  const label = `${which === "new" ? "새" : "이전"} 강의 자료 ${page}쪽`;
  return (
    <figure>
      <a href={src} target="_blank" rel="noopener noreferrer">
        <img loading="lazy" src={src} alt={label} />
      </a>
      <figcaption>{label}</figcaption>
    </figure>
  );
}
