// JSON 수집 데이터에서 변경되지 않은 하위 객체의 참조를 재사용한다.
export function shareUnchanged<T>(previous: T, incoming: T): T {
  if (Object.is(previous, incoming)) return previous;
  if (
    !previous ||
    !incoming ||
    typeof previous !== "object" ||
    typeof incoming !== "object"
  )
    return incoming;
  if (Array.isArray(previous) !== Array.isArray(incoming)) return incoming;
  const previousRecord = previous as Record<string, unknown>;
  const incomingRecord = incoming as Record<string, unknown>;
  const keys = Object.keys(incomingRecord);
  let unchanged = keys.length === Object.keys(previousRecord).length;
  const entries = keys.map((key) => {
    const value = Object.hasOwn(previousRecord, key)
      ? shareUnchanged(previousRecord[key], incomingRecord[key])
      : incomingRecord[key];
    if (
      !Object.hasOwn(previousRecord, key) ||
      !Object.is(value, previousRecord[key])
    )
      unchanged = false;
    return [key, value] as const;
  });
  if (unchanged) return previous;
  return (
    Array.isArray(incoming)
      ? entries.map(([, value]) => value)
      : Object.fromEntries(entries)
  ) as T;
}
