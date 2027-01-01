// 온라인 좌석 번호는 수강생이 입력한 전화번호 끝 4자리이다.
// 번호는 1 이상의 정수로 주고받으므로 0000은 10000으로 저장하고 표시할 때 되돌린다.
export const ZERO_ONLINE_NUMBER = 10000;
export const ONLINE_CODE_HINT = "휴대전화 번호 끝 4자리를 입력해 주세요.";

// 끝 4자리가 같은 수강생은 접속한 순서대로 1234, 1234-2, 1234-3으로 구분한다.
// 1234-2는 201234로 저장한다.
const ORDER_UNIT = 100000;
const MAX_ORDER = 100;

const isOnline = (seatId) => String(seatId ?? "").startsWith("online-");

export function parseOnlineCode(value) {
  const match = /^(\d{4})(?:-([1-9]\d{0,2}))?$/.exec(
    String(value ?? "").trim(),
  );
  if (!match) return null;
  const order = Number(match[2] ?? 1);
  if (order > MAX_ORDER || (match[2] && order < 2)) return null;
  return onlineNumberInOrder(Number(match[1]) || ZERO_ONLINE_NUMBER, order);
}

export const onlineNumberInOrder = (seatNumber, order) =>
  order > 1 ? order * ORDER_UNIT + seatNumber : seatNumber;

// 같은 번호가 있어 뒤에 순서를 붙인 번호인지 확인한다.
export const isOrderedOnlineNumber = (seatNumber) => seatNumber > ORDER_UNIT;

export function formatOnlineCode(seatNumber) {
  const order = Math.floor(seatNumber / ORDER_UNIT);
  const code = String((seatNumber % ORDER_UNIT) % ZERO_ONLINE_NUMBER);
  return code.padStart(4, "0") + (order ? `-${order}` : "");
}

// 아직 수강생이 접속하지 않은 온라인 좌석에는 입력 가능한 범위 밖의 번호를 배정한다.
export const isEmptyOnlineNumber = (seatNumber) =>
  seatNumber > ZERO_ONLINE_NUMBER && !isOrderedOnlineNumber(seatNumber);

// 온라인 좌석은 4자리로, 현장 좌석은 번호 그대로 표시한다.
export const seatNumberText = (seatId, seatNumber) =>
  isOnline(seatId) &&
  Number.isSafeInteger(seatNumber) &&
  seatNumber > 0 &&
  !isEmptyOnlineNumber(seatNumber)
    ? formatOnlineCode(seatNumber)
    : String(seatNumber);
