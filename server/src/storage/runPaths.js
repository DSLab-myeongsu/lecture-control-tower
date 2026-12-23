// 이전 JSON 저장 경로와 현재 JSONL 저장 경로에서 동일한 실행 폴더를 계산한다.
export function journalRunRoot(filePath) {
  if (!filePath) return filePath;
  return /\.jsonl?$/.test(filePath)
    ? filePath.replace(/\.jsonl?$/, "")
    : `${filePath}-runs`;
}
