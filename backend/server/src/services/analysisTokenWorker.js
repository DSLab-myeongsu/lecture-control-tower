import { parentPort, workerData } from "node:worker_threads";

const { messages, model } = workerData;
let inputTokens;
let countingMethod;
try {
  const { encodingForModel, getEncoding } = await import("js-tiktoken");
  let encoding;
  // OpenAI 모델은 알려진 모델별 인코딩을 사용한다. 다른 모델은 참고용 토크나이저이다.
  const modelName = model.startsWith("openai/")
    ? model.slice("openai/".length).split(":")[0]
    : null;
  if (modelName) {
    try {
      encoding = encodingForModel(modelName);
      countingMethod = "model_tokenizer_estimate";
    } catch {
      /* 신규 모델 */
    }
  }
  if (!encoding) {
    encoding = getEncoding("o200k_base");
    countingMethod = "reference_tokenizer_estimate";
  }
  // 역할/메시지 경계와 답변 시작 토큰의 추정 오버헤드도 포함한다.
  // 특수 토큰 모양의 학생 코드도 평범한 텍스트로 계산한다.
  inputTokens =
    3 +
    messages.reduce(
      (sum, message) =>
        sum +
        3 +
        encoding.encode(message.role, [], []).length +
        encoding.encode(message.content, [], []).length,
      0,
    );
} catch {
  // 설치 누락/토크나이저 실패 시 조용히 과소계산하지 않도록 보수적인 바이트 추정 사용.
  countingMethod = "utf8_byte_estimate";
  inputTokens =
    3 +
    messages.reduce(
      (sum, message) =>
        sum +
        3 +
        Buffer.byteLength(message.role) +
        Buffer.byteLength(message.content),
      0,
    );
}
parentPort.postMessage({ inputTokens, countingMethod });
