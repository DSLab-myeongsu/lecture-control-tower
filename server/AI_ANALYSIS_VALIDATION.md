# AI 오류 분석 검증

- 직접 오류·반대 근거 우선 보존, 부수 관찰의 생략은 검증 모델에 명시.
- 미등록 모델 계열은 다른 제공자와 비교하되 실제 반환 모델 ID 확인. 제공자/계열 차이는 통계적 독립성을 보장하지 않음.
- 추가 조회로 새로운 관찰 내용이 확보될 때만 반복 복구 허용. 기존 시간·라운드·토큰·도구 예산 유지.

## 정확도 평가 계획

실제 VS Code 오류 사례를 별도로 준비하고 원인 정답과 허용 가능한 근거를 사람이 지정한다. 미정의 변수, 잘못된 경로, 패키지 누락, 처리된 예외 후 다른 실패, 저장 전 진단, 오래된 관찰, 근거 부족 및 악성 지시 포함 사례를 평가한다. 원인 정확도, 잘못된 원인 승인율, 원인 추정 불가율, 평균 비용 및 시간을 모델 조합별로 기록한다. 모의 응답 테스트는 실제 모델 정확도를 입증하지 않는다.

## 회귀 테스트 결과

기존 버전: 70개 중 63개 통과, 7개 실패. 변경 버전: 74개 중 67개 통과, 동일한 기존 7개 실패. 실제 OpenRouter 및 VS Code 통합 테스트 미수행.

## v7 검증

AI 분석 및 저널 관련 테스트 95개 통과. 기존 전체 서버 테스트에서는 별도 실패가 관찰되었으며 전체 통과를 보장하지 않는다. npm 의존성 설치는 DNS 오류로 실패했다. 실제 모델 및 VS Code 연동 정확도는 미검증.

## v8 검증

핵심 관찰 누락 시 원인 승인 차단, 모델 목록 및 ZDR 경로 사전 확인, 제공자 메타데이터의 정확한 모델 ID/별칭 확인, 수동 실측 평가 집계 스크립트 추가. AI 분석 및 저널 관련 테스트 98개 통과. 사전 확인 API 응답은 모의 테스트로 검증했으며 실제 API 호환성 및 실제 모델 정확도는 미검증. npm 오프라인 설치는 캐시 부재로 실패. 핵심 근거 누락 시 자동 재조회 대신 추정 불가를 반환하는 보수적 정책 적용.

## v9 검증

- 핵심 관찰 누락 시 남은 라운드와 기존 예산 내에서 좁은 범위의 추가 조회 요청. 동일 관찰 반복 시 종료. 기존 누락 근거를 삭제하지 않으므로 재조회로도 해결되지 않는 경우 추정 불가 유지.
- 대상 파일 및 노트북 셀 소스의 검증 전달 우선순위 강화. 기존 필드별 제한 유지.
- 모델 사전 확인 성공 결과를 인증 정보 및 모델 조합별 30초 캐싱, 일시 장애 1회 재시도. 만료된 결과 사용 금지.
- `node --test test/analysis*.test.js test/errorAnalysis.test.js test/llmAnalysisJournal.test.js`: 99개 통과, 실패 0개 (Node 22.16.0). 전체 서버 및 실제 OpenRouter/VS Code 통합 검증은 미수행.

## v10 검증

- 검증 전달 시 완전히 동일한 관찰만 통합하고 원래 근거 ID를 보존. 관찰 시점이나 조회 범위가 다르면 통합하지 않음. 서로 다른 누락 근거를 임의로 제거하지 않음.
- 빈 진단 조회 및 조회 범위·커버리지 변경을 복구 판단에 반영.
- 수동 평가 사례 4개 추가. 실제 모델 정확도 및 VS Code 통합 검증은 미수행.
- Node 22.16.0에서 AI 분석 및 저널 테스트 101개 통과, 실패 0개. 전체 서버 테스트는 미수행.

### v11 verification recovery

- Exact complete same-time observations may cover duplicate delivery omissions; distinct or truncated observations remain blocked.
- Recovery also considers contradiction and timing mismatch when the verifier requests additional data; a new observation is required before another candidate is verified.
- Verification supplement capacity can expand using reported model context and remaining configured token budget; existing approval and default limits remain in place.
- Local command: `node --test test/analysis*.test.js test/agentTools.test.js` — 109 passed, 0 failed. Live provider and VS Code integration not exercised.
