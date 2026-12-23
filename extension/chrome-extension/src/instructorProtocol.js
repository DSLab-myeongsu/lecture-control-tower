export function validSnapshot(value) {
  if (!value || !value.counts) return false;
  const counts = ["green", "yellow", "red"].map((level) => value.counts[level]);
  return (
    [...counts, value.connected, value.responded].every(
      (count) => Number.isSafeInteger(count) && count >= 0,
    ) &&
    counts.reduce((sum, count) => sum + count, 0) === value.responded &&
    value.responded <= value.connected
  );
}

export function socketUrl(serverUrl) {
  return serverUrl.replace(/^http/, "ws") + "/api/instructor/socket";
}

export async function instructorRequest(
  serverUrl,
  path,
  { token, accessCode } = {},
  fetcher = fetch,
) {
  const response = await fetcher(serverUrl + "/api/instructor/" + path, {
    method: accessCode === undefined ? "GET" : "POST",
    headers:
      accessCode === undefined
        ? { Authorization: "Bearer " + token }
        : { "Content-Type": "application/json" },
    ...(accessCode === undefined
      ? {}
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
          : "강사 서버 연결 또는 접속 설정을 확인하세요.";
    throw Object.assign(new Error(message), {
      status: response.status,
      code: body?.code,
    });
  }
  return response.json();
}
