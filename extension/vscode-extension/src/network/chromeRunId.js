// 서버 실행 ID는 시작 시각과 UUID로 구성된다.
function isChromeRunId(runId) {
  return (
    typeof runId === "string" &&
    /^(?:\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
      runId,
    )
  );
}
module.exports = { isChromeRunId };
