export function mountInstructorSignals(document, window, onRoleChange) {
  const hostId = "lct-instructor-signals";
  document.getElementById(hostId)?.remove();
  const host = document.createElement("div");
  host.id = hostId;
  host.style.cssText =
    "all:initial!important;position:fixed!important;right:16px!important;bottom:16px!important;z-index:2147483647!important;display:none!important;max-width:calc(100vw - 32px)!important";
  const shadow = host.attachShadow({ mode: "closed" });
  const stylesheet = new window.CSSStyleSheet();
  stylesheet.replaceSync(`
    :host { color-scheme: light; }
    * { box-sizing: border-box; }
    .card { display:grid;grid-template-columns:repeat(3,minmax(0,1fr));align-items:center;gap:10px;
      padding:13px 14px;border:1px solid #dfd9ec;border-radius:12px;background:#fff;
      box-shadow:0 1px 3px #30234e08,0 4px 14px #30234e16;
      color:#242238;font:14px/1.4 Pretendard,"Noto Sans KR","Segoe UI","Malgun Gothic",sans-serif;
      width: min(410px,calc(100vw - 32px)); }
    strong { display:flex;align-items:center;gap:5px;font-size:15px;white-space:nowrap; }
    svg { color:#5940a4;flex-shrink:0; }
    .item { display:flex;align-items:center;justify-content:center;gap:6px;white-space:nowrap;
      padding:8px 6px;border-radius:10px;font-weight:500; }
    .item i { width:11px;height:11px;border-radius:50%;background:var(--lamp);flex-shrink:0; }
    .item b { font-variant-numeric:tabular-nums;margin-left:2px; }
    .green { --lamp:#25b583;background:#e6f8f1;color:#116b50; }
    .yellow { --lamp:#ffb51d;background:#fff6df;color:#895408; }
    .red { --lamp:#f66560;background:#fff0ef;color:#ae393c; }
    .total { grid-column:2/4;display:flex;align-items:center;justify-content:flex-end;gap:8px;color:#666277;font-size:13px;white-space:nowrap; }
    progress { width:54px;height:7px;border-radius:8px;overflow:hidden;border:0;background:#ece7f5;appearance:none; }
    progress::-webkit-progress-bar { background:#ece7f5; } progress::-webkit-progress-value { background:#5940a4;border-radius:8px; }
    .notice { grid-column:1/4;color:#666277;font-size:12px; }
    [hidden] { display:none!important; }
    @media(max-width:280px) { .card{grid-template-columns:1fr}.total,.notice{grid-column:1}.total{justify-content:flex-start}.item b{width:auto} }
    @media(max-width:430px) { .card{gap:8px 5px;padding:12px}.total{font-size:12px}progress{display:none}.item{font-size:12px;gap:3px;flex-wrap:wrap}.item b{width:100%;text-align:center;margin:0}strong{font-size:14px} }
  `);
  shadow.adoptedStyleSheets = [stylesheet];
  // 기존 대시보드의 신호 색상, 명칭, 집계 및 응답률을 그대로 사용
  const card = document.createElement("section");
  card.className = "card";
  card.setAttribute("aria-label", "실시간 수업 신호");
  const heading = document.createElement("strong");
  const svgNamespace = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(svgNamespace, "svg");
  for (const [key, value] of Object.entries({
    width: "17",
    height: "17",
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  }))
    icon.setAttribute(key, value);
  const path = document.createElementNS(svgNamespace, "path");
  path.setAttribute(
    "d",
    "M16.24 7.76a6 6 0 0 1 0 8.48m-8.48 0a6 6 0 0 1 0-8.48m11.31-2.83a10 10 0 0 1 0 14.14m-14.14 0a10 10 0 0 1 0-14.14",
  );
  const circle = document.createElementNS(svgNamespace, "circle");
  for (const [key, value] of Object.entries({ cx: "12", cy: "12", r: "2" }))
    circle.setAttribute(key, value);
  icon.append(path, circle);
  heading.append(icon, "수업 신호");
  const totalContainer = document.createElement("span");
  totalContainer.className = "total";
  const progress = document.createElement("progress");
  progress.max = 1;
  progress.value = 0;
  progress.setAttribute("aria-label", "수업 신호 응답률");
  const total = document.createElement("span");
  total.textContent = "—";
  totalContainer.append(progress, total);
  card.append(heading, totalContainer);
  const counts = [];
  for (const [level, label] of Object.entries({
    green: "좋아요",
    yellow: "빨라요",
    red: "막혔어요",
  })) {
    const item = document.createElement("span");
    item.className = "item " + level;
    const count = document.createElement("b");
    count.dataset.level = level;
    count.textContent = "—";
    item.append(document.createElement("i"), label, count);
    card.append(item);
    counts.push(count);
  }
  const notice = document.createElement("span");
  notice.className = "notice";
  notice.setAttribute("role", "status");
  notice.hidden = true;
  card.append(notice);
  shadow.append(card);
  function render(state) {
    const active = state.status !== "signed-out";
    onRoleChange(active);
    if (!active) {
      host.style.setProperty("display", "none", "important");
      return;
    }
    host.style.setProperty("display", "block", "important");
    for (const element of counts)
      element.textContent = state.snapshot
        ? state.snapshot.counts[element.dataset.level] + "명"
        : "—";
    total.textContent = state.snapshot
      ? state.snapshot.responded +
        "명 응답 · 접속 " +
        state.snapshot.connected +
        "명"
      : "연결 대기 중";
    progress.max = state.snapshot?.connected || 1;
    progress.value = state.snapshot?.responded || 0;
    progress.hidden = !state.snapshot;
    notice.hidden = state.status === "connected";
    notice.textContent =
      state.status === "fallback"
        ? "실시간 연결 복구 중 · HTTP 조회"
        : state.status === "permission-required"
          ? "서버 접근 권한 필요"
          : "서버 연결 복구 중";
  }
  document.documentElement.append(host);
  // 브라우저 전체 화면 요소에서도 가능한 경우 수업 신호를 표시
  function handleFullscreen() {
    const target = document.fullscreenElement;
    if (target && !["VIDEO", "IFRAME"].includes(target.tagName))
      target.append(host);
    else document.documentElement.append(host);
  }
  document.addEventListener("fullscreenchange", handleFullscreen);
  let disposed = false;
  let port;
  let retry;
  function subscribe() {
    if (disposed) return;
    try {
      port = chrome.runtime.connect({ name: "instructor-signals" });
      port.onMessage.addListener(render);
      port.onDisconnect.addListener(() => {
        if (disposed) return;
        // lastError를 확인하여 확장 프로그램 갱신 시 이전 연결을 정리
        void chrome.runtime.lastError;
        host.style.setProperty("display", "none", "important");
        if (chrome.runtime?.id) retry = window.setTimeout(subscribe, 1000);
        else dispose();
      });
    } catch {
      dispose();
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    window.clearTimeout(retry);
    try {
      port?.disconnect();
    } catch {
      /* 이전 확장 컨텍스트 종료 */
    }
    document.removeEventListener("fullscreenchange", handleFullscreen);
    host.remove();
  }
  subscribe();
  return dispose;
}
