import { useState } from "react";
import { BookOpen, Download, TriangleAlert, Upload } from "lucide-react";
import LectureDetail from "./LectureDetail";
import { NoticeMessage, PageHeading, StatusLabel } from "./ReportParts";
import { LECTURE_STATES } from "./lectureView";
import {
  refreshReportStatus,
  reportUrl,
  sendReport,
  useReportData,
  type Lecture,
  type Notice,
} from "./reportsApi";

const LIST_URL = reportUrl("/lectures");
// 진행 중인 작업이 있으면 더 자주 조회한다.
const listInterval = (lectures: Lecture[]) =>
  lectures.some((lecture) => lecture.state === "running") ? 3_000 : 10_000;

const OPEN_LABELS: Partial<Record<Lecture["state"], string>> = {
  ready: "초안 확인하기",
  confirm: "파일 확인하기",
  running: "진행 상황 보기",
  stopped: "이어서 하기",
};

export default function LectureMaterialsPage() {
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [sending, setSending] = useState(false);
  const { data, error, reload } = useReportData<Lecture[]>(
    LIST_URL,
    listInterval,
  );

  // 성공하면 true를 반환한다.
  async function send(path: string, body: unknown, params = {}) {
    setSending(true);
    let sent = true;
    try {
      setNotice(await sendReport(`/lecture/${path}`, body, params));
    } catch (error) {
      setNotice({ text: (error as Error).message, detail: "", failed: true });
      sent = false;
    }
    setSending(false);
    reload();
    void refreshReportStatus();
    return sent;
  }

  if (selected)
    return (
      <div className="lct-dashboard-page lct-reports">
        <NoticeMessage notice={notice} onClose={() => setNotice(null)} />
        <LectureDetail
          key={selected}
          lectureId={selected}
          sending={sending}
          onSend={send}
          onBack={() => setSelected(null)}
        />
      </div>
    );

  return (
    <div className="lct-dashboard-page lct-reports">
      <PageHeading
        icon={BookOpen}
        title="강의 자료 관리"
        description="강의 자료가 새로 나오거나 바뀌면 PDF를 넣습니다. 바뀐 부분만 초안을 만들고, 승인하면 리포트에 반영합니다."
      />
      <NoticeMessage notice={notice} onClose={() => setNotice(null)} />
      {error && (
        <p className="lct-connection-notice" role="status">
          <TriangleAlert size={16} aria-hidden="true" />
          {error} 연결되면 자동으로 표시됩니다.
        </p>
      )}
      {data && (
        <section className="lct-card lct-help-list">
          <div className="lct-section-heading">
            <h3>강의 ({data.length}개)</h3>
          </div>
          {data.map((lecture) => (
            <LectureRecord
              key={lecture.id}
              lecture={lecture}
              sending={sending}
              onOpen={() => {
                setNotice(null);
                setSelected(lecture.id);
              }}
              onUpload={async (file) => {
                if (await send("upload", file, { lecture: lecture.id }))
                  setSelected(lecture.id);
              }}
              onRemake={() => send("remake", { lecture: lecture.id })}
            />
          ))}
        </section>
      )}
    </div>
  );
}

function LectureRecord({
  lecture,
  sending,
  onOpen,
  onUpload,
  onRemake,
}: {
  lecture: Lecture;
  sending: boolean;
  onOpen: () => void;
  onUpload: (file: File) => void;
  onRemake: () => void;
}) {
  const [tone, text] = LECTURE_STATES[lecture.state];
  const { registered, job } = lecture;
  const openLabel = OPEN_LABELS[lecture.state];
  return (
    <article className={`lct-help-record ${tone}`}>
      <div className="lct-section-heading">
        <div>
          <h3>{lecture.title}</h3>
          <p>
            {registered
              ? `${registered.pages}쪽`
              : "강의 자료를 넣으면 이 강의의 리포트를 만들 수 있습니다."}
          </p>
        </div>
        <StatusLabel tone={tone} text={text} />
      </div>
      {registered && (
        <dl className="lct-help-details">
          <div>
            <dt>개념</dt>
            <dd>{registered.concepts}개</dd>
          </div>
          <div>
            <dt>실습</dt>
            <dd>{registered.practices}개</dd>
          </div>
          <div>
            <dt>만든 리포트</dt>
            <dd>{lecture.reports}종</dd>
          </div>
          <div>
            <dt>다시 만들 리포트</dt>
            <dd>{lecture.outdated}종</dd>
          </div>
        </dl>
      )}
      {job?.error && (
        <p className="lct-report-problem">
          {job.name}: {job.error}
        </p>
      )}
      <div className="lct-actions">
        {openLabel ? (
          <button type="button" className="primary" onClick={onOpen}>
            {openLabel}
          </button>
        ) : (
          <label className={`lct-report-upload ${sending ? "disabled" : ""}`}>
            <Upload size={16} aria-hidden="true" />
            {sending
              ? "처리하는 중"
              : registered
                ? "바뀐 강의 자료 넣기"
                : "강의 자료 넣기"}
            <input
              type="file"
              accept="application/pdf,.pdf"
              disabled={sending}
              onChange={(event) => {
                const file = event.target.files?.[0];
                // 같은 파일을 다시 선택할 수 있도록 비운다.
                event.target.value = "";
                if (file) onUpload(file);
              }}
            />
          </label>
        )}
        {registered && (
          <a
            className="lct-report-link"
            href={reportUrl("/lecture/summary.pdf", { lecture: lecture.id })}
          >
            <Download size={16} aria-hidden="true" />
            요약본 PDF 내려받기
          </a>
        )}
        {lecture.state === "registered" && lecture.remake > 0 && (
          <button
            type="button"
            disabled={sending}
            onClick={() => {
              if (
                window.confirm(
                  `수강생 ${lecture.remake}명의 리포트를 다시 만듭니다. 모델 비용이 듭니다. 시작하시겠습니까?`,
                )
              )
                onRemake();
            }}
          >
            리포트 {lecture.outdated}종 다시 만들기
          </button>
        )}
      </div>
    </article>
  );
}
