import { useState } from "react";
import { ArrowLeft, BookOpen, TriangleAlert } from "lucide-react";
import LectureDraftForm from "./LectureDraftForm";
import { PageHeading, StatusLabel } from "./ReportParts";
import { LECTURE_STATES } from "./lectureView";
import { reportUrl, useReportData, type LectureDetailData } from "./reportsApi";

// 초안을 고치는 동안에는 갱신하지 않고, 작업 진행 중이거나 아직 데이터를 받지 못한 경우에만 갱신한다.
const shouldRefreshLecture = (lecture: LectureDetailData | null) =>
  !lecture || lecture.state === "running";

export default function LectureDetail({
  lectureId,
  sending,
  onSend,
  onBack,
}: {
  lectureId: string;
  sending: boolean;
  onSend: (path: string, body: unknown) => Promise<boolean>;
  onBack: () => void;
}) {
  const [edited, setEdited] = useState(false);
  const {
    data: lecture,
    error,
    reload,
  } = useReportData<LectureDetailData>(
    reportUrl("/lecture", { lecture: lectureId }),
    {
      scope: "lectures",
      lectureId,
      shouldRefresh: shouldRefreshLecture,
    },
  );

  async function act(
    action: string,
    body: Record<string, FormDataEntryValue> = {},
  ) {
    if (!(await onSend(action, { ...body, lecture: lectureId }))) return;
    setEdited(false);
    if (action === "discard" || action === "approve") onBack();
    else reload();
  }

  function goBack() {
    if (
      !edited ||
      window.confirm("저장하지 않은 내용이 있습니다. 목록으로 가시겠습니까?")
    )
      onBack();
  }

  return (
    <>
      <PageHeading
        icon={BookOpen}
        title={lecture?.title ?? "강의 자료"}
        description={
          lecture
            ? lecture.fileName || LECTURE_STATES[lecture.state][1]
            : "강의 자료를 불러오는 중입니다."
        }
      >
        <div className="lct-actions">
          <button type="button" onClick={goBack}>
            <ArrowLeft size={16} aria-hidden="true" />
            목록으로
          </button>
        </div>
      </PageHeading>
      {error && (
        <p className="lct-connection-notice" role="alert">
          <TriangleAlert size={16} aria-hidden="true" />
          {error}
        </p>
      )}
      {lecture?.draft ? (
        <LectureDraftForm
          key={lecture.draft.createdAt}
          lecture={lecture}
          draft={lecture.draft}
          sending={sending}
          edited={edited}
          onEdit={setEdited}
          onSend={act}
        />
      ) : (
        lecture && (
          <LectureProgress lecture={lecture} sending={sending} onSend={act} />
        )
      )}
    </>
  );
}

function LectureProgress({
  lecture,
  sending,
  onSend,
}: {
  lecture: LectureDetailData;
  sending: boolean;
  onSend: (action: string) => void;
}) {
  const { state, job, registered, samePages } = lecture;
  const [tone, text] = LECTURE_STATES[state];
  const log = job && job.log.length > 0 && (
    <ol className="lct-report-log">
      {job.log.map((line, index) => (
        <li key={index}>{line}</li>
      ))}
    </ol>
  );
  const problem = job?.error && (
    <p className="lct-report-problem">{job.error}</p>
  );
  const button = (action: string, label: string, primary = false) => (
    <button
      type="button"
      className={primary ? "primary" : ""}
      disabled={sending}
      onClick={() => onSend(action)}
    >
      {label}
    </button>
  );
  return (
    <section className="lct-card">
      <div className="lct-section-heading">
        <h3>
          {state === "confirm"
            ? "이 강의의 파일이 맞습니까?"
            : state === "stopped"
              ? "초안을 만들다가 멈췄습니다"
              : (job?.name ?? "강의 자료")}
        </h3>
        <StatusLabel tone={tone} text={text} />
      </div>
      {state === "running" && (
        <p className="lct-report-hint">
          이 화면을 닫아도 계속합니다. 서비스를 켠 터미널은 닫지 마세요.
        </p>
      )}
      {state === "confirm" && registered && (
        <p>
          등록된 강의 자료와 절반 넘게 다릅니다. 이전 {registered.pages}쪽
          가운데 그대로인 쪽은 {samePages}쪽입니다. 다른 강의의 파일이면 버리고,
          맞으면 이어서 진행합니다.
        </p>
      )}
      {state === "stopped" && (
        <p>이어서 하면 이미 정리한 부분에는 비용이 다시 들지 않습니다.</p>
      )}
      {problem || log}
      <div className="lct-actions">
        {state === "running" &&
          job?.name === "강의 자료 정리" &&
          button("stop", "멈추기")}
        {state === "confirm" && button("continue", "계속하기", true)}
        {state === "stopped" && button("continue", "이어서 하기", true)}
        {(state === "confirm" || state === "stopped") &&
          button("discard", "이 파일 버리기")}
      </div>
    </section>
  );
}
