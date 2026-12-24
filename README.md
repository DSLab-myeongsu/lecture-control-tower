# Lecture Control Tower

## 1. 프로젝트 개요

## 2. 주요 기능

### 2.1. 강의 참여 및 좌석 관리

- Chrome 확장 프로그램을 통한 강의 참여 및 좌석 연결
- 현장·온라인 수강생 구분 및 통합 좌석 관리
- 대시보드를 통한 좌석 배치 설정 및 편집
- 수강생의 접속 상태 및 지원 상태 실시간 시각화
- 연결 중단 시 수강생 세션 복구

### 2.2. 실습 환경 모니터링

- VS Code 연동을 통한 수강생별 실습 상태 모니터링
- 프로젝트 구조, 소스 코드, Jupyter Notebook, 터미널 및 Problems 정보 시각화
- 파일 편집·저장, 오류 발생·해소 등 실습 환경 변경 사항 자동 반영
- 조교 호출 시 실습 정보 수집 및 조교의 파일 상세 조회 지원
- 수집·전송 상태 및 터미널 추적 범위 표시

### 2.3. AI 기반 오류 원인 분석

- 수강생의 실습 환경 정보를 기반으로 AI Agent의 오류 원인 분석
- 읽기 전용 도구를 활용한 오류 관련 실습 정보 추가 조회
- 별도의 검증 모델을 활용한 분석 결과 검증
- 오류 유형, 추정 오류 원인 및 해결 방법 시각화
- 오류 진단 이력 및 진단 시점의 실습 환경 조회

### 2.4. 실시간 화면 공유

- 온라인 수강생의 Chrome 확장 프로그램을 통한 화면 공유 요청
- 대시보드에서 화면 공유 요청 확인 및 수락·거절
- 수강생이 직접 선택한 화면의 실시간 공유
- WebRTC 기반 P2P 화면 전송
- 직접 연결 실패 시 서버 중계 방식으로 전환
- 화면 공유 상태 및 연결 상태 실시간 시각화

## 6. 설치 및 실행

### 6.1. 사전 요구 사항

| 소프트웨어         | 비고                             |
| ------------------ | -------------------------------- |
| Node.js 24 이상    | `server/package.json` 및 CI 기준 |
| Python 3.11        | 설문·평가 기능                   |
| Visual Studio Code | 실습 환경 연동                   |
| Google Chrome      | 수강생 확장 프로그램 실행        |
| Cloudflared        | 운영 환경 실행                   |

### 6.2. 초기 설정

프로젝트 루트에서 의존성 설치 및 환경 설정 파일 생성.

```powershell
npm run setup
```

`server/.env` 파일에서 환경 변수 설정.

| 환경 변수                       | 설명              |
| ------------------------------- | ----------------- |
| `LECTURE_NAME`                  | 강의명            |
| `STUDENT_ACCESS_CODE`           | 수강생 접속 코드  |
| `DASHBOARD_ACCESS_CODE`         | 조교 접속 코드    |
| `OPENROUTER_API_KEY`            | OpenRouter API 키 |
| `OPENROUTER_MODEL`              | AI 분석 모델      |
| `OPENROUTER_VERIFICATION_MODEL` | AI 검증 모델      |

수강생과 조교의 접속 코드는 서로 다른 값으로 설정.

### 6.3. 개발 환경 실행

```powershell
npm run dev
```

- 서버 주소: `http://localhost:3000`
- 조교 대시보드: `http://localhost:3000/dashboard/`
- 통신 방식: HTTP 및 WS

### 6.4. 운영 환경 실행

```powershell
npm run start
```

- 서버 주소: Cloudflare Tunnel에서 발급된 HTTPS 주소
- 조교 대시보드: 발급된 주소의 `/dashboard/`
- 통신 방식: HTTPS 및 WSS

Cloudflare Tunnel 주소 발급 및 Chrome 확장 프로그램의 서버 주소 자동 설정.

### 6.5. Chrome 확장 프로그램 설치

개발 환경과 운영 환경 모두 동일한 설치 방식 적용.

1. Chrome에서 `chrome://extensions` 접속
2. 개발자 모드 활성화
3. **압축해제된 확장 프로그램을 로드합니다.** 선택
4. `extension/chrome-extension/.output/chrome-mv3` 디렉터리 선택

최초 설치 이후에는 재설치 없이 확장 프로그램 재빌드 후
`chrome://extensions`에서 해당 확장 프로그램의 새로고침 버튼을 클릭하여 갱신 가능.

운영 환경에서 Cloudflare Tunnel 주소가 변경된 경우에도 동일한 방식으로 갱신.

### 6.6. VS Code 확장 프로그램 설치

```powershell
npm --prefix extension/vscode-extension run package
```

1. VS Code에서 `Ctrl+Shift+P` 입력
2. `Extensions: Install from VSIX...` 선택
3. 생성된 `.vsix` 파일 선택

Chrome 확장 프로그램에서 좌석 접속 후 VS Code 연동 및 실습 정보 공유 동의 진행.

서버 주소 자동 연동으로 별도의 주소 설정 및 터널 주소 변경에 따른 재패키징 불필요.

### 6.7. 실행 종료

실행 터미널에서 `Ctrl+C` 입력.
