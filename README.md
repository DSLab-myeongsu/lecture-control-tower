# Lecture Control Tower

프로젝트의 구현 정책, 개발 컨벤션 및 AI 에이전트 작업 지침은 다음 문서에 정리되어 있습니다.

| 문서                                    | 주요 내용                            |
| --------------------------------------- | ------------------------------------ |
| [POLICY.md](./docs/POLICY.md)           | 기능별 구현 정책 및 시스템 설계 원칙 |
| [CONVENTIONS.md](./docs/CONVENTIONS.md) | 코드 작성 및 Git 관리 규칙           |
| [AGENTS.md](./AGENTS.md)                | AI 에이전트 작업 및 코드 수정 지침   |

Windows 플로팅 버전은 [로컬 실행과 VS Code 연결 안내](floating-client/README.md)를 참고하세요.

테스트 PC에서 `start-capture-test.cmd`를 실행하면 [5175번 설문·평가 관리](http://127.0.0.1:5175/#seminar-admin)에서 세 강의의 설문과 평가를 시험할 수 있어요. 테스트 응답은 별도 파일에 저장돼요.

## 1. 개요


### 1.1. 개발 배경 및 목적

### 1.2. 시스템 구성

## 2. 주요 기능

### 2.1. 수강생 및 좌석 관리

### 2.2. 실습 환경 모니터링

VS Code 확장 프로그램을 통해 수강생의 실습 환경 데이터를 이벤트 기반으로
수집하고, 조교 대시보드에서 VS Code와 유사한 인터페이스로 시각화.

**모니터링 대상**

| 구분          | 주요 내용                          |
| ------------- | ---------------------------------- |
| 프로젝트 구조 | 작업 공간 내 파일 및 디렉터리 구조 |
| 일반 파일     | 소스 코드 및 텍스트 내용           |
| Notebook      | 셀의 소스 코드 및 실행 결과        |
| Problems      | 오류 및 경고 진단 정보             |
| Terminal      | Shell Integration 기반 터미널 출력 |

**데이터 수집 시점**

- 최초 연결
- 파일 저장 및 파일 구조 변경
- 오류 발생 및 해결
- 조교 호출
- 작업 공간 변경
- 조교의 파일 조회 요청

**주요 특징**

- 활성 파일, 이벤트 발생 파일 및 오류 관련 파일 중심의 선별적 수집
- 조교의 프로젝트 구조 탐색 및 개별 파일 전체 내용 조회
- 수집 데이터의 중복 없는 누적 관리 및 변경 사항 실시간 동기화
- 재접속 시 누락된 변경 사항 복구
- 수집량 및 수집 시간 제한을 통한 시스템 부하 최소화

> 세부 수집 기준 및 데이터 관리 정책은 [POLICY.md](./docs/POLICY.md#4-실습-환경-모니터링-정책) 참조.

### 2.3. AI 기반 오류 원인 분석

#### Agent Tool 목록

수강생이 작업 공유와 외부 AI 분석에 동의한 뒤 조교가 분석을 요청하면 다음 읽기 전용 도구를 사용할 수 있어요.

- 진단 · 편집기 — `get_diagnostics`, `get_active_document`, `get_open_documents`, `read_source_file`
- 터미널 · 작업 — `get_terminal_status`, `get_terminal_execution`, `get_task_execution`
- 프로젝트 — `get_workspace_info`, `find_workspace_files`, `read_directory`
- 노트북 — `get_notebook_documents`, `get_notebook_cells`, `get_notebook_execution`
- 디버깅 — `get_debug_session`, `get_debug_execution`
- 환경 — `get_environment_info`, `get_workspace_configuration`, `get_extension_info`

### 2.4. 온라인 수강생 화면 공유

### 2.5. 조교 호출 및 지원 관리

### 2.6. 온·오프라인 질의응답

### 2.7. 강의별 로그 관리

## 3. 시스템 아키텍처

### 3.1. 전체 시스템 구조

### 3.2. 통신 구조

| 통신 대상          | 통신 목적                          | 기본 프로토콜 | 대체 방식        |
| ------------------ | ---------------------------------- | ------------- | ---------------- |
| 수강생 ↔ 서버      | 접속 인증 및 연결 종료             | HTTP(S)       | —                |
| 수강생 ↔ 서버      | 상태 동기화, 조교 호출 및 질의응답 | WS(S)         | HTTP(S)          |
| 수강생 ↔ 서버      | 실습 환경 데이터 전송              | HTTP(S)       | —                |
| 조교 ↔ 서버        | 접속 인증 및 로그 조회             | HTTP(S)       | —                |
| 조교 ↔ 서버        | 상태 동기화 및 수강생 관리         | WS(S)         | HTTP(S)          |
| 조교 ↔ 서버        | 실습 환경 변경 알림                | WS(S)         | HTTP Polling     |
| 조교 ↔ 서버        | 실습 환경 상세 조회                | HTTP(S)       | —                |
| 수강생 ↔ 서버      | AI Agent 요청 및 응답              | WS(S)         | HTTP(S)          |
| 수강생·조교 ↔ 서버 | 화면 공유 시그널링                 | WS(S)         | HTTP(S)          |
| 수강생 ↔ 조교      | 실시간 화면 공유                   | WebRTC        | HTTP 프레임 조회 |
| 서버 ↔ OpenRouter  | LLM API 호출                       | HTTPS         | —                |

## 4. 기술 스택

## 5. 프로젝트 구조

## 6. 설치 및 실행

### 6.1. 사전 요구 사항

| 소프트웨어         | 개발 환경 버전 | 설치 안내                                                                                                    |
| ------------------ | -------------- | ------------------------------------------------------------------------------------------------------------ |
| Node.js            | v24.19.0       | [공식 다운로드](https://nodejs.org/)                                                                         |
| Visual Studio Code | v1.151.0       | [공식 다운로드](https://code.visualstudio.com/)                                                              |
| cloudflared        | v2026.12.2     | [공식 설치 가이드](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) |

Windows 환경에서 `cloudflared` 설치:

```powershell
winget install --id Cloudflare.cloudflared --source winget
```

> 명시된 버전은 프로젝트 개발 환경을 기준으로 함.

### 6.2. 환경 변수 설정

`server/.env` 파일에서 강의 정보, 접속 인증 및 AI 분석 환경 설정.

```dotenv
LECTURE_NAME=AI Agent
STUDENT_ACCESS_CODE=2027-student
DASHBOARD_ACCESS_CODE=2027-ta
OPENROUTER_API_KEY=
OPENROUTER_MODEL=openai/gpt-6-luna
OPENROUTER_VERIFICATION_MODEL=openai/gpt-5.4
```

| 환경 변수                       | 설명                    |
| ------------------------------- | ----------------------- |
| `LECTURE_NAME`                  | 강의명                  |
| `STUDENT_ACCESS_CODE`           | 수강생 접속 코드        |
| `DASHBOARD_ACCESS_CODE`         | 조교 대시보드 접속 코드 |
| `OPENROUTER_API_KEY`            | OpenRouter API 키       |
| `OPENROUTER_MODEL`              | 오류 원인 분석 모델     |
| `OPENROUTER_VERIFICATION_MODEL` | 오류 원인 검증 모델     |

- 수강생과 조교의 접속 코드는 서로 다른 값으로 설정.
- AI 기반 오류 원인 분석 기능 사용 시 [OpenRouter API 키](https://openrouter.ai/keys) 발급 필요.
- 기타 환경 변수는 기본값 사용을 권장하며, 세부 설정은 `server/.env.example` 참조.

### 6.3. 서버 실행

**1. 서버 실행**

프로젝트 루트 디렉터리에서 다음 명령어 실행.

```powershell
cd server
npm ci
npm start
```

**2. Cloudflare Tunnel 실행**

수강생 및 외부 조교의 접속을 위해 각각 별도의 터미널에서 실행.

수강생 전용 Tunnel:

```powershell
cloudflared tunnel --url http://127.0.0.1:3001
```

조교 전용 Tunnel:

```powershell
cloudflared tunnel --url http://127.0.0.1:3002
```

| 구분        | 기본 포트 | 용도                           |
| ----------- | --------- | ------------------------------ |
| 메인 서버   | `3000`    | 서버 API 및 로컬 대시보드 연동 |
| 수강생 전용 | `3001`    | 수강생 확장 프로그램 연결      |
| 조교 전용   | `3002`    | 외부 조교 대시보드 접속        |

> Cloudflare Quick Tunnel의 HTTPS 주소는 Tunnel 재실행 시 변경될 수 있음.

### 6.4. 조교 대시보드 접속

**로컬 접속**

서버가 실행 중인 상태에서 프로젝트 루트 디렉터리를 기준으로 다음 명령어 실행.

```powershell
cd dashboard
npm ci
npm run dev
```

브라우저에서 `http://localhost:5173` 접속.

**외부 접속**

프로젝트 루트 디렉터리를 기준으로 대시보드 빌드.

```powershell
cd dashboard
npm ci
npm run build
```

1. 조교 전용 Cloudflare Tunnel의 HTTPS 주소 접속.
2. `DASHBOARD_ACCESS_CODE`에 설정한 접속 코드 입력.
3. 조교 대시보드 접속.

### 6.5. VS Code 확장 프로그램 설치 및 실행

**1. 서버 주소 설정**

`student-extension/package.json` 파일에서 `lectureControl.serverUrl`의 `default` 값을 수강생 전용 Cloudflare Tunnel의 HTTPS 주소로 변경.

**2. 확장 프로그램 패키징**

프로젝트 루트 디렉터리에서 다음 명령어 실행.

```powershell
cd student-extension
npm ci
npm run package
```

생성 파일: `lecture-control-tower-0.0.1.vsix`

**3. 확장 프로그램 설치**

VS Code 명령 팔레트(`Ctrl + Shift + P`)에서
`Extensions: Install from VSIX...` 실행 후 생성된 VSIX 파일 선택.

또는 다음 명령어를 통해 설치 가능.

```powershell
code --install-extension lecture-control-student-0.0.1.vsix
```

**4. 수강생 접속**

1. VS Code에서 실습 폴더 열기.
2. 수강 방식 선택.
3. 좌석 번호 선택.
4. 수강생 접속 코드 입력.
5. 작업 정보 공유 및 외부 AI 분석 동의 여부 선택.

자동 연결 화면이 표시되지 않는 경우 명령 팔레트에서
`Lecture Control: Connect` 실행.

### 6.6. Chrome 확장 프로그램 설치 및 실행

추후 작성 예정.
