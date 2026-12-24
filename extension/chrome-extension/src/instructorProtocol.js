export function validSnapshot(value) {
  if (!value || !value.counts) return false;
  const counts = ["green", "yellow", "red"].map((level) => value.counts[level]);
  return (
    [...counts, value.connected, value.responded].every(
      (count) => Number.isSafeInteger(count) && count >= 0,
    ) &&
    counts.reduce((sum, count) => sum + count, 0) === value.responded &&
    value.responded <= value.connected &&
    (value.questions === undefined ||
      (Array.isArray(value.questions) &&
        value.questions.length <= 500 &&
        new Set(value.questions.map((q) => q?.id)).size ===
          value.questions.length &&
        value.questions.every(
          (q) =>
            q &&
            typeof q.id === "string" &&
            q.id.length <= 128 &&
            q.id.length > 0 &&
            typeof q.text === "string" &&
            q.text.trim().length > 0 &&
            q.text.length <= 1000 &&
            typeof q.presentedAt === "string" &&
            Number.isFinite(Date.parse(q.presentedAt)),
        )))
  );
}

export function socketUrl(serverUrl) {
  return serverUrl.replace(/^http/, "ws") + "/api/instructor/socket";
}

export async function instructorRequest(
  serverUrl,
  path,
  { token, accessCode, body } = {},
  fetcher = fetch,
) {
  const response = await fetcher(serverUrl + "/api/instructor/" + path, {
    method: accessCode === undefined && body === undefined ? "GET" : "POST",
    headers:
      accessCode === undefined
        ? {
            Authorization: "Bearer " + token,
            ...(body === undefined
              ? {}
              : { "Content-Type": "application/json" }),
          }
        : { "Content-Type": "application/json" },
    ...(accessCode === undefined
      ? body === undefined
        ? {}
        : { body: JSON.stringify(body) }
      : { body: JSON.stringify({ accessCode }) }),
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const message =
      response.status === 401
        ? "강사 접속 코드 또는 인증을 확인하세요."
        : response.status === 429
          ? "잠시 후 다시 시도하세요."
          : response.status === 409
            ? body?.error || "질문 상태가 변경되었습니다. 새로고침하세요."
            : "강사 서버 연결 또는 접속 설정을 확인하세요.";
    throw Object.assign(new Error(message), {
      status: response.status,
      code: body?.code,
    });
  }
  return response.json();
}
