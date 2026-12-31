import { useEffect, useRef } from "react";
import { ShieldCheck } from "lucide-react";
import { dashboardEvents } from "../../shared/dashboardEvents";
import { dashboardReadSignal } from "../../shared/dashboardReadTimeout";
import "./seminarAdmin.css";

const adminUrl = "/survey-admin/admin";
const SURVEY_REFRESH_DEBOUNCE_MS = 300;

export default function SeminarAdminPage() {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    const frame = iframeRef.current;
    if (!frame) return;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let needsResync = false;
    let request: AbortController | undefined;
    let navigating = false;
    let refreshAfterNavigation = false;

    const refreshFrame = async (destination?: string, pushHistory = false) => {
      const frameDocument = frame.contentDocument;
      const frameWindow = frame.contentWindow;
      if (!frameDocument || !frameWindow) return;
      const frameUrl = frameDocument.URL;
      if (!frameUrl.startsWith(window.location.origin + adminUrl)) return;
      if (!destination && navigating) {
        refreshAfterNavigation = true;
        return;
      }

      request?.abort();
      const controller = new AbortController();
      request = controller;
      navigating = Boolean(destination);
      try {
        const response = await fetch(destination ?? frameUrl, {
          cache: "no-store",
          signal: dashboardReadSignal(controller.signal),
        });
        if (!response.ok || response.redirected) {
          if (destination && !controller.signal.aborted)
            frameWindow.location.assign(destination);
          return;
        }
        const nextDocument = new DOMParser().parseFromString(
          await response.text(),
          "text/html",
        );
        // 조회 중 탭이나 서버 실행을 변경하면 이전 문서의 응답을 적용하지 않는다.
        if (
          controller.signal.aborted ||
          frame.contentDocument !== frameDocument ||
          frameDocument.URL !== frameUrl
        )
          return;
        // 새 결과가 준비될 때까지 기존 화면과 스타일시트를 유지한다.
        const selection = '.admin-courses [aria-current="page"]';
        if (
          destination ||
          frameDocument.querySelector(selection)?.getAttribute("href") !==
            nextDocument.querySelector(selection)?.getAttribute("href")
        ) {
          const main = frameDocument.querySelector("main#content");
          const nextMain = nextDocument.querySelector("main#content");
          if (!main || !nextMain) return;
          const focusedNav = frameDocument.activeElement?.closest(
            ".admin-types, .admin-courses",
          );
          if (pushHistory && destination && destination !== frameUrl)
            frameWindow.history.pushState(null, "", destination);
          frameDocument.title = nextDocument.title;
          main.replaceChildren(
            ...frameDocument.importNode(nextMain, true).childNodes,
          );
          if (destination) frameWindow.scrollTo(0, 0);
          if (focusedNav)
            main
              .querySelector<HTMLElement>(
                `.${focusedNav.className} [aria-current="page"]`,
              )
              ?.focus({ preventScroll: true });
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
        if (
          destination &&
          !controller.signal.aborted &&
          frame.contentDocument === frameDocument
        )
          frameWindow.location.assign(destination);
      } finally {
        if (request === controller) {
          navigating = false;
          if (refreshAfterNavigation) {
            refreshAfterNavigation = false;
            scheduleRefresh();
          }
        }
      }
    };

    const onNavigate = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const link = (event.target as Element | null)?.closest<HTMLAnchorElement>(
        ".admin-types a, .admin-courses a",
      );
      if (
        !link ||
        link.origin !== window.location.origin ||
        !link.pathname.startsWith(adminUrl + "/")
      )
        return;
      event.preventDefault();
      void refreshFrame(link.href, true);
    };
    const onHistory = () => {
      if (frame.contentDocument) void refreshFrame(frame.contentDocument.URL);
    };
    let detachFrame = () => {};
    const bindFrame = () => {
      detachFrame();
      request?.abort();
      navigating = false;
      const doc = frame.contentDocument;
      const view = frame.contentWindow;
      if (!doc || !view) return;
      doc.addEventListener("click", onNavigate);
      view.addEventListener("popstate", onHistory);
      detachFrame = () => {
        doc.removeEventListener("click", onNavigate);
        view.removeEventListener("popstate", onHistory);
      };
    };
    frame.addEventListener("load", bindFrame);
    bindFrame();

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
      frame.removeEventListener("load", bindFrame);
      detachFrame();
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
