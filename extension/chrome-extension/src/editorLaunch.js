// 외부 앱 실행은 iframe이 아닌 최상위 브라우저 문맥에 요청한다.
export function requestEditorLaunch(
  document,
  launch,
  hasUserActivation,
  now = Date.now(),
) {
  if (!launch || !Number.isFinite(launch.expiresAt) || launch.expiresAt <= now)
    return "expired";

  const editorUri = new URL(launch.uri);
  if (
    editorUri.protocol !== "vscode:" ||
    editorUri.host !== "lecture-control-local.lecture-control-tower" ||
    editorUri.pathname !== "/connect" ||
    editorUri.username ||
    editorUri.password ||
    editorUri.hash ||
    !editorUri.searchParams.get("identity")
  )
    throw Error("VS Code 연동 주소가 올바르지 않습니다.");

  // 비동기 티켓 발급 중 사용자 활성화가 만료되었다면 직접 클릭을 기다린다.
  if (!hasUserActivation) return "activation-required";

  const editorLink = document.createElement("a");
  editorLink.href = editorUri.href;
  editorLink.target = "_top";
  editorLink.rel = "noreferrer";
  document.body.append(editorLink);
  try {
    editorLink.click();
  } finally {
    editorLink.remove();
  }
  return "requested";
}
