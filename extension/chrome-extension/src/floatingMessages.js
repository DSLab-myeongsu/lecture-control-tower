// 양쪽 모두 지정된 Window와 Origin을 사용하며 와일드카드 전송을 허용하지 않는다.
export function isMessageFrom(event, targetWindow, targetOrigin) {
  return Boolean(
    targetWindow &&
    targetOrigin &&
    event.source === targetWindow &&
    event.origin === targetOrigin,
  );
}

export function postWindowMessage(targetWindow, targetOrigin, message) {
  if (!targetWindow || !targetOrigin || targetOrigin === "*") return false;
  targetWindow.postMessage(message, targetOrigin);
  return true;
}

function validWebOrigin(value) {
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && url.origin === value)
      return value;
  } catch {
    // Origin이 없거나 잘못된 경우 채널을 열지 않는다.
  }
  return undefined;
}

export function floatingPopupUrl(popupUrl, parentOrigin) {
  const url = new URL(popupUrl);
  const origin = validWebOrigin(parentOrigin);
  // no-referrer를 유지하고 페이지의 경로가 아닌 Origin만 로컬 URL 조각에 전달한다.
  if (origin)
    url.hash = new URLSearchParams({ parentOrigin: origin }).toString();
  return url.href;
}

export function getPopupParentOrigin(window) {
  if (window.parent === window) return undefined;
  const configuredOrigin = validWebOrigin(
    new URLSearchParams(window.location.hash?.slice(1)).get("parentOrigin"),
  );
  const ancestorOrigin = validWebOrigin(window.location.ancestorOrigins?.[0]);
  // 최신 브라우저는 no-referrer일 때 ancestorOrigins를 null로 가릴 수 있다.
  // 실제 Origin을 읽을 수 있는 경우 전달된 값과도 일치해야 한다.
  if (configuredOrigin && ancestorOrigin && configuredOrigin !== ancestorOrigin)
    return undefined;
  return configuredOrigin ?? ancestorOrigin;
}

export function createPopupParentChannel(window) {
  const parentWindow = window.parent;
  const parentOrigin = getPopupParentOrigin(window);
  const pendingState = new Map();
  let announced = false;
  let ready = false;

  function send(message) {
    if (!parentOrigin) return;
    if (!ready) {
      // 초기 상태는 종류별 최신 값만 보관하고 일시적인 드래그 이벤트는 제외한다.
      for (const [name, value] of Object.entries(message)) {
        if (name !== "modalDrag") pendingState.set(name, value);
      }
      return;
    }
    postWindowMessage(parentWindow, parentOrigin, message);
  }

  function announce(restored = false) {
    if (!parentOrigin || announced) return;
    announced = true;
    postWindowMessage(parentWindow, parentOrigin, {
      popupReady: true,
      restored,
    });
  }

  function accept(event) {
    if (!announced || !isMessageFrom(event, parentWindow, parentOrigin))
      return false;
    if (!ready) {
      // 부모의 load 확인 및 응답 이후에만 상태 보고와 제어 메시지 처리 시작.
      if (
        event.data?.popupReadyAck !== true ||
        typeof event.data.panelExpanded !== "boolean"
      )
        return false;
      ready = true;
      if (pendingState.size) {
        send(Object.fromEntries(pendingState));
        pendingState.clear();
      }
    }
    return true;
  }

  function close() {
    if (announced)
      postWindowMessage(parentWindow, parentOrigin, { popupReady: false });
    announced = false;
    ready = false;
    pendingState.clear();
  }

  return { embedded: Boolean(parentOrigin), send, announce, accept, close };
}
