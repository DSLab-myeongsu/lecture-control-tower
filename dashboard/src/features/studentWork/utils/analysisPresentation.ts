interface AnalysisResponse {
  estimatedCause: string | null;
  reasoning: string;
  solution?: string;
  additionalData: string[];
  validationStatus?: string;
  truncated?: boolean;
}

type AnalysisPresentation =
  | { kind: "estimated"; cause: string; solution: string; warning?: string }
  | { kind: "unavailable"; message: string };

export const ERROR_TYPE_LABELS: Record<string, string> = {
  syntax: "문법 오류",
  type: "타입 오류",
  reference: "참조 오류",
  dependency: "의존성 오류",
  configuration: "설정 오류",
  io: "입출력 오류",
  permission: "권한 오류",
  network: "네트워크 오류",
  resource: "자원 오류",
  logic: "논리 오류",
  runtime: "실행 오류",
  unknown: "미분류",
};

// 의미적 거부와 검증 요청 실패를 구분하여 표시한다.
export function getAnalysisPresentation(
  result: AnalysisResponse,
): AnalysisPresentation {
  const cause = result.estimatedCause?.trim();
  if (cause && result.validationStatus !== "verification_failed") {
    return {
      kind: "estimated",
      cause,
      solution: result.solution?.trim() || "해결 방법이 제시되지 않았습니다.",
      ...(result.validationStatus === "semantic_rejected"
        ? { warning: "검증 모델이 해당 분석 결과를 승인하지 않았습니다." }
        : {}),
    };
  }
  return {
    kind: "unavailable",
    message:
      result.validationStatus === "verification_failed"
        ? "검증 모델의 검증을 완료하지 못했습니다. 다시 분석해 주세요."
        : result.truncated
          ? "AI 응답이 완료되지 않았습니다. 다시 분석해 주세요."
          : "오류 원인을 찾을 수 없습니다. 수강생의 최근 실습 상황을 확인해 주세요.",
  };
}
