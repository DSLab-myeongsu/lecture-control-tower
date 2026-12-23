# Lecture Control Tower

## 1. 프로젝트 개요

## 2. 주요 기능

### 2.1. 강의 참여 및 좌석 관리

- Chrome 확장 프로그램을 통한 현장 수강생, 온라인 수강생 및 강사 접속
- 참여 유형별 접속 코드 기반 인증
- 현장 및 온라인 수강생의 좌석 구분 및 실시간 연결 상태 관리
- VS Code 확장 프로그램 연동
- 통신 장애 발생 시 자동 재연결 및 세션 복구
- 수강생의 수업 신호 전송 및 강사의 실시간 집계 결과 확인

| 참여 유형     | 주요 기능                                                                |
| ------------- | ------------------------------------------------------------------------ |
| 현장 수강생   | 좌석 연결, VS Code 연동, 수업 신호 전송, 강사 질문, 조교 호출            |
| 온라인 수강생 | 좌석 연결, VS Code 연동, 수업 신호 전송, 강사 질문, 실습 질문, 화면 공유 |
| 강사          | 실시간 수업 신호 집계 확인                                               |
| 조교          | 좌석 배치, 연결 상태 확인 및 좌석 연결 해제                              |

세부 운영 정책은 [POLICY.md](./docs/POLICY.md) 참고.

### 2.2. 실습 환경 모니터링

- VS Code 확장 프로그램을 통한 수강생 실습 환경 모니터링
- 프로젝트 구조, 소스 코드, Jupyter Notebook, Problems 및 실행 상태 확인
- 최초 연동 시 실습 프로젝트 정보 수집
- 파일 편집·저장, 오류 발생·해소 및 프로젝트 구조 변경에 따른 실시간 정보 갱신
- 조교 대시보드를 통한 수강생별 실습 환경 및 파일 상세 조회
- 통신 장애 및 데이터 수집 실패에 대한 자동 복구
- 수강생의 정보 공유 동의에 기반한 실습 환경 모니터링

세부 운영 정책은 [POLICY.md](./docs/POLICY.md) 참고.

### 2.3. AI 기반 오류 원인 분석

### 2.4. 실시간 화면 공유

### 2.5. 조교 호출 및 지원 관리

### 2.6. 온라인 질의응답

### 2.7. 강의 설문조사

### 2.8. 강의별 로그 관리

## 3. 시스템 아키텍처

### 3.1. 전체 시스템 구조

### 3.2. 통신 구조

## 4. 기술 스택

## 5. 프로젝트 구조

## 6. 설치 및 실행

### 6.1. 사전 요구 사항

| 소프트웨어         | 비고                      |
| ------------------ | ------------------------- |
| Node.js 24 이상    | `server/package.json` 및 CI 기준 |
| Python 3.11        | 설문·평가 기능            |
| Visual Studio Code | 실습 환경 연동            |
| Google Chrome      | 수강생 확장 프로그램 실행 |
| Cloudflared        | 운영 환경 실행            |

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

운영 환경에서 Cloudflare Tunnel 주소가 변경된 경우 확장 프로그램 갱신.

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

## 7. 테스트

```powershell
npm test
npm run format -- --check
```

- `npm test`: `scripts`, `server`, `dashboard`, `extension/vscode-extension`, `extension/chrome-extension` 전체 테스트 실행
- `npm run format`: Prettier 기반 전체 코드 포맷 적용 (`--check` 옵션으로 검사)

## 8. 관련 문서

- [POLICY.md](./docs/POLICY.md) — 시스템 운영 정책 및 기능별 동작 기준
- [CONVENTIONS.md](./docs/CONVENTIONS.md) — 코드 작성 규칙 및 개발 컨벤션
