# 테스트 실행 및 운영 검증

Node.js 24 권장. 최초 실행 시 `npm ci --prefix server`, `npm ci --prefix dashboard`, `npm ci --prefix student-extension`으로 의존성을 설치한다.

- `npm test`: 전체 자동 테스트 실행 (실패한 구성 요소가 있어도 나머지 실행)
- `npm run test:coverage`: 구성 요소별 Node.js 커버리지 출력
- `npm run test:server`, `npm run test:dashboard`, `npm run test:student`: 개별 실행
- `npm --prefix server run test:transport`, `npm --prefix student-extension run test:transport`: 각 transport 디렉터리의 전체 테스트 실행
- `npm --prefix student-extension run test:notebook`: 노트북 회귀 테스트 실행
- `npm --prefix dashboard run build`: 대시보드 빌드 검증

GitHub Actions는 push 및 pull request에서 각 구성 요소를 독립적으로 검증한다.

## 테스트 디렉터리 구성

각 구성 요소의 `test/` 아래에 기능별 디렉터리를 두고, `*.test.js`, `*.test.mjs`, `*.test.cjs`만 재귀적으로 실행한다.

| 구성 요소         | 기능별 디렉터리                                                             |
| ----------------- | --------------------------------------------------------------------------- |
| server            | analysis, transport, sessions, storage, monitoring, questions, screen-share |
| dashboard         | analysis, transport, seating, monitoring, support, screen-share             |
| student-extension | analysis, transport, monitoring, screen-share                               |

공통 테스트 헬퍼는 `test-support/`, 수동 실습용 파일은 `student-extension/test-workspace/`에 유지한다. 서버의 `evaluation/`은 AI 평가용 데이터 및 스크립트로 자동 테스트와 구분한다.

## 실제 운영 환경 검증 체크리스트

자동 테스트와 별도로 테스트용 강의 및 가상 데이터를 사용한다. 실제 인증 코드와 API 키는 저장소에 커밋하지 않는다.

| 항목                | 절차 및 통과 기준                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| 동시 접속           | 예상 최대 수강생 수로 접속 및 저장 요청을 동시에 실행하고 좌석 중복, 누락, 서버 오류 여부 확인 |
| 다수 조교           | 동일 호출을 동시에 처리하고 한 요청만 상태 전환에 성공하는지 확인                              |
| Tunnel 및 WebSocket | 외부 네트워크에서 연결 후 네트워크를 끊었다 복구하고 재연결 및 상태 동기화 확인                |
| WebRTC              | 서로 다른 네트워크에서 화면 공유 및 종료 확인; STUN만으로 연결 불가능한 환경은 별도 기록       |
| VS Code 및 Jupyter  | Extension Host에서 연결, 파일 저장, 터미널 및 셀 오류, 조교 호출 시 데이터 갱신 확인           |
| AI 분석             | 테스트 오류를 대상으로 실제 OpenRouter 호출 및 분석 근거, 실패 처리 확인                       |
| 서버 재시작         | 기존 세션 재인증 요구, 현재 실행만 대시보드에 표시, 이전 로그 파일 보존 확인                   |

실행 환경, 접속 인원, 성공 여부, 오류 및 재현 절차를 기록한다. 이 체크리스트는 자동 테스트 통과를 의미하지 않는다.
