export const DEFAULT_LECTURE_NAME = "Lecture Control Tower";

// 강의명을 그대로 폴더명으로 사용하므로 Windows에서도 유효한 이름만 허용한다.
export function validLectureName(value) {
  if (typeof value !== "string") return false;
  const name = value.trim();
  return (
    name.length > 0 &&
    name.length <= 100 &&
    !/[<>:"/\\|?*\x00-\x1f\x7f]/.test(value) &&
    !name.endsWith(".") &&
    !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(name)
  );
}

export function createLectureSettings(lectureName = DEFAULT_LECTURE_NAME) {
  if (!validLectureName(lectureName))
    throw new RangeError("Invalid lecture name");
  return { get: () => ({ lectureName: lectureName.trim() }) };
}
