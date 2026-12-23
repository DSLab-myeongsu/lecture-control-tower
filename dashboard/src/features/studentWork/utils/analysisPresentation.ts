interface AnalysisResponse {
  estimatedCause: string | null;
  reasoning: string;
  additionalData: string[];
  validationStatus?: string;
  truncated?: boolean;
}

export type AnalysisPresentation =
  | { kind: "estimated"; cause: string; reasoning: string }
  | {
      kind: "unavailable";
      cause: string;
      additionalData: string[];
      emptyMessage: string;
    };

// 검증 실패 시 추가 데이터가 없는 것을 임의의 데이터 요청으로 대체하지 않는다.
export function getAnalysisPresentation(
  result: AnalysisResponse,
): AnalysisPresentation {
  const cause = result.estimatedCause?.trim();
  if (cause && result.validationStatus !== "verification_failed") {
    return { kind: "estimated", cause, reasoning: result.reasoning };
  }

  const additionalData = [
    ...new Set(
      (result.additionalData ?? []).map((item) => item.trim()).filter(Boolean),
    ),
  ];
  const emptyMessage =
    result.validationStatus === "verification_failed"
      ? "검증을 완료하지 못해 필요한 추가 데이터를 판단할 수 없습니다. 다시 분석해 주세요."
      : result.truncated
        ? "응답이 완료되지 않아 필요한 추가 데이터를 판단할 수 없습니다. 다시 분석해 주세요."
        : "필요한 추가 데이터가 제시되지 않았습니다.";

  return {
    kind: "unavailable",
    cause: result.reasoning === "현재 수강생의 실습 상황을 다시 확인해 주세요." ? result.reasoning : "원인 추정 불가",
    additionalData,
    emptyMessage,
  };
}
