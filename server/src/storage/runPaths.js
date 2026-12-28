// 이전 JSON 저장 경로와 현재 JSONL 저장 경로에서 동일한 실행 폴더를 계산한다.
export function journalRunRoot(filePath) {
  if (filePath == null || filePath === "") return filePath;
  if (typeof filePath !== "string") {
    throw new TypeError("Journal file path must be a string");
  }
  return /\.jsonl?$/.test(filePath)
    ? filePath.replace(/\.jsonl?$/, "")
    : `${filePath}-runs`;
}
