const status = document.getElementById("status");
const openEditor = document.getElementById("open-editor");

function showFailure(message) {
  openEditor.hidden = true;
  openEditor.removeAttribute("href");
  status.textContent = message;
}

async function prepareLaunch() {
  try {
    const id = location.hash.slice(1);
    const response = await chrome.runtime.sendMessage({
      type: "editor-launch",
      id,
    });
    if (!response.ok || !response.result?.editorUri)
      throw Error(response.error || "확장 프로그램에서 다시 연결하세요.");
    const { editorUri, expiresAt } = response.result;
    const expire = () =>
      showFailure(
        "연동 요청의 유효 시간이 종료되었습니다. 미연동 상태라면 확장 프로그램에서 다시 연결하세요.",
      );
    if (expiresAt <= Date.now()) return expire();
    openEditor.href = editorUri;
    openEditor.hidden = false;
    status.textContent = "VS Code를 열고 강의 서버 연결을 승인하세요.";
    // 자동 탐색 대신 실제 클릭으로 운영체제의 URI 처리기를 실행한다.
    openEditor.addEventListener("click", (event) => {
      if (Date.now() >= expiresAt) {
        event.preventDefault();
        expire();
      } else {
        status.textContent =
          "Chrome에서 VS Code 열기를 허용하세요. 실행되지 않으면 VS Code 및 수강생 확장 프로그램 설치 상태를 확인하세요.";
      }
    });
    setTimeout(expire, Math.max(0, expiresAt - Date.now()));
  } catch (error) {
    showFailure(error.message);
  }
}
void prepareLaunch();
