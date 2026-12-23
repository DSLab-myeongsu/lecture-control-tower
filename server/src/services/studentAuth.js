import { randomBytes, createHash, timingSafeEqual } from "node:crypto";

// 빈 인증 값만 거부하며 개발자가 정한 코드의 길이와 문자 종류는 제한하지 않는다.
export function requireAccessCode(value, settingName = "STUDENT_ACCESS_CODE") {
  if (typeof value !== "string" || value.length === 0)
    throw new Error(`${settingName} must be configured in server/.env`);
  return value;
}
const digest = (value) => createHash("sha256").update(value).digest();
export function matchesSecret(value, expected) {
  return (
    typeof value === "string" &&
    typeof expected === "string" &&
    timingSafeEqual(digest(value), digest(expected))
  );
}
// 인증 정보는 수강생 객체 및 영속 로그에 포함하지 않는다.
const credentials = new WeakMap();

// 등록 요청 ID와 발급 토큰의 해시만 보존하여, 연결 종료 후 지연된 등록을 식별한다.
export function registrationRequestHash(clientId, connectId) {
  return digest(
    JSON.stringify([
      "lct-registration-request",
      clientId.toLowerCase(),
      connectId.toLowerCase(),
    ]),
  ).toString("hex");
}
export function registrationTokenHash(clientId, token) {
  return digest(
    JSON.stringify(["lct-registration-token", clientId.toLowerCase(), token]),
  ).toString("hex");
}
export function rememberRegistration(student, connectId, previousToken) {
  const registrationHashes = credentials.get(student)?.registrationHashes;
  if (!registrationHashes) return;
  if (typeof connectId === "string")
    registrationHashes.add(
      registrationRequestHash(student.clientId, connectId),
    );
  if (typeof previousToken === "string")
    registrationHashes.add(
      registrationTokenHash(student.clientId, previousToken),
    );
}
export const registrationHistory = (student) =>
  credentials.get(student)?.registrationHashes ?? new Set();

export function issueSession(student, connectId, previousToken) {
  const token = randomBytes(32).toString("base64url");
  // 확장 호스트 인수로 토큰이 교체되어도 같은 세션의 이전 등록 이력은 폐기하지 않는다.
  const registrationHashes = registrationHistory(student);
  registrationHashes.add(registrationTokenHash(student.clientId, token));
  credentials.set(student, {
    token,
    connectId,
    registrationHashes,
    startedAt: Date.now(),
  });
  rememberRegistration(student, connectId, previousToken);
  return token;
}
export const sessionToken = (student) => credentials.get(student)?.token;
export const validSession = (student, token) =>
  matchesSecret(token, sessionToken(student));
export function validReconnect(student, token, connectId) {
  return (
    validSession(student, token) ||
    (typeof connectId === "string" &&
      credentials.get(student)?.connectId === connectId)
  );
}
export function unconfirmedRegistrationExpired(
  student,
  timeoutMs,
  now = Date.now(),
) {
  const credential = credentials.get(student);
  return Boolean(
    credential?.connectId && now - credential.startedAt >= timeoutMs,
  );
}
export function acknowledgeSession(student) {
  const credential = credentials.get(student);
  if (credential) credential.connectId = null;
}
export function bearerToken(request) {
  return /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
    request.headers.authorization ?? "",
  )?.[1];
}
