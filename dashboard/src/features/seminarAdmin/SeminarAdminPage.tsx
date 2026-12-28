import { useEffect, useRef } from "react";
import { ShieldCheck } from "lucide-react";
import { dashboardEvents } from "../../shared/dashboardEvents";
import "./seminarAdmin.css";

const adminUrl = "/survey-admin/admin";
const SURVEY_REFRESH_DEBOUNCE_MS = 300;

export default function SeminarAdminPage() {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let needsResync = false;
    let request: AbortController | undefined;

    const refreshFrame = async () => {
      const frameDocument = iframeRef.current?.contentDocument;
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameDocument || !frameWindow) return;
      const frameUrl = frameDocument.URL;
      if (!frameUrl.startsWith(window.location.origin + adminUrl)) return;

      request?.abort();
      const controller = new AbortController();
      request = controller;
      try {
        const response = await fetch(frameUrl, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok || response.redirected) return;
        const nextDocument = new DOMParser().parseFromString(
          await response.text(),
          "text/html",
        );
        // 조회 중 탭이나 서버 실행을 변경하면 이전 문서의 응답을 적용하지 않는다.
        if (
          controller.signal.aborted ||
          iframeRef.current?.contentDocument !== frameDocument ||
          frameDocument.URL !== frameUrl
        )
          return;
        // 서버가 재시작되어 기본 조회 대상이 바뀐 경우에만 새 문서를 연다.
        const selection = '.admin-courses [aria-current="page"]';
        if (
          frameDocument.querySelector(selection)?.getAttribute("href") !==
          nextDocument.querySelector(selection)?.getAttribute("href")
        ) {
          frameWindow.location.reload();
          return;
        }
        // 프레임 전체를 새로고침하지 않아 선택값, 포커스, 스크롤 위치를 유지한다.
        const update = (selector: string) => {
          const current = frameDocument.querySelector(selector);
          const next = nextDocument.querySelector(selector);
          if (current && next && !current.isEqualNode(next))
            current.replaceWith(frameDocument.importNode(next, true));
        };
        const currentCounts = frameDocument.querySelectorAll(
          ".admin-courses strong",
        );
        const nextCounts = nextDocument.querySelectorAll(
          ".admin-courses strong",
        );
        if (currentCounts.length === nextCounts.length) {
          currentCounts.forEach((count, index) => {
            if (count.textContent !== nextCounts[index].textContent)
              count.textContent = nextCounts[index].textContent;
          });
        }
        update("#survey-result-content");
        update(".intake-controls");
      } catch {
        // 연결 복구 또는 다음 설문 이벤트에서 다시 조회한다.
      }
    };

    const scheduleRefresh = () => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(
        () => void refreshFrame(),
        SURVEY_REFRESH_DEBOUNCE_MS,
      );
    };

    const onSurveyChanged = () => {
      scheduleRefresh();
    };
    const onDisconnect = () => {
      needsResync = true;
    };
    const onConnect = () => {
      if (!needsResync) return;
      needsResync = false;
      scheduleRefresh();
    };

    dashboardEvents.on("survey:changed", onSurveyChanged);
    dashboardEvents.on("disconnect", onDisconnect);
    dashboardEvents.on("connect", onConnect);
    return () => {
      clearTimeout(refreshTimer);
      request?.abort();
      dashboardEvents.off("survey:changed", onSurveyChanged);
      dashboardEvents.off("disconnect", onDisconnect);
      dashboardEvents.off("connect", onConnect);
    };
  }, []);

  return (
    <section
      className="lct-dashboard-page lct-seminar-admin"
      aria-labelledby="seminar-admin-title"
    >
      <header className="lct-page-heading">
        <div className="lct-page-title">
          <span className="lct-page-icon">
            <ShieldCheck size={23} aria-hidden="true" />
          </span>
          <div>
            <h2 id="seminar-admin-title">설문·평가 관리</h2>
            <p>서버 실행별 강의 전·후 설문 결과를 확인합니다.</p>
          </div>
        </div>
      </header>
      <iframe
        ref={iframeRef}
        src={adminUrl}
        title="설문·평가 관리 화면"
        sandbox="allow-downloads allow-forms allow-same-origin"
      />
    </section>
  );
}
