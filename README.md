# Lecture Control Tower

Windows 플로팅 버전은 [로컬 실행과 VS Code 연결 안내](floating-client/README.md)를 참고하세요.

## 1. 프로젝트 개요

### 1.1. 개발 배경 및 목적

### 1.2. 주요 기능

### 1.3. 시스템 구성

## 2. 주요 기능

### 2.1. 수강생 및 좌석 관리

### 2.1. 수강생 및 좌석 관리

### 2.1. 수강생 및 좌석 관리

- 공통 접속 코드 기반 수강생 접속 및 세션 관리
- 온·오프라인 수강생 좌석 분리 및 배치 관리
- 좌석 추가·삭제 및 배치 편집
- 수강생 접속 및 실습 상태 실시간 시각화
- 지수 백오프(Exponential Backoff) 및 지터(Jitter) 기반 자동 재접속
  - 30초 초과 미응답 시 재접속 대기 전환
  - 5분간 기존 세션 및 좌석 유지
  - 재접속 성공 시 기존 세션 및 좌석 복구

<p align="left">
  <img src="docs/images/connection-state.png" alt="수강생 접속 상태 전이" width="30%">
</p>

#### 좌석 배치도

<p align="left">
  <img src="docs/images/seat-layout.png" alt="좌석 배치도" width="80%">
</p>

### 2.2. 실습 환경 모니터링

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

### 3.1. 전체 아키텍처

### 3.2. 서버

### 3.3. 조교 대시보드

### 3.4. VS Code 확장 프로그램

### 3.5. Chrome 확장 프로그램

### 3.6. 데이터 통신 구조

### 3.7. 데이터 저장 구조

## 4. 기술 스택

### 4.1. Frontend

### 4.2. Backend

### 4.3. Extension

### 4.4. AI

### 4.5. Infrastructure

## 5. 프로젝트 구조

## 6. 설치 및 실행

### 6.1. 사전 요구 사항

| 구분        | 요구 사항                                                   |
| ----------- | ----------------------------------------------------------- |
| 서버 운영자 | Node.js v24.22.3 이상, npm, cloudflared, OpenRouter API Key |
| 조교        | 웹 브라우저                                                 |
| 수강생      | VS Code 1.93.0 이상                                         |

### 6.2. 환경 변수 설정

`server/.env.example`을 복사하여 `server/.env` 파일 생성 후 환경 변수 설정

```dotenv
HOST=127.0.0.1
PORT=3000
TUNNEL_PORT=3001
DASHBOARD_TUNNEL_PORT=3002
LECTURE_NAME=Lecture Control Tower
STUDENT_ACCESS_CODE=
DASHBOARD_ACCESS_CODE=
OPENROUTER_API_KEY=
OPENROUTER_MODEL=
OPENROUTER_VERIFICATION_MODEL=
LOG_LEVEL=info
```

| 환경 변수                       | 설명                    |
| ------------------------------- | ----------------------- |
| `LECTURE_NAME`                  | 강의명                  |
| `STUDENT_ACCESS_CODE`           | 수강생 공통 접속 코드   |
| `DASHBOARD_ACCESS_CODE`         | 조교 대시보드 접속 코드 |
| `OPENROUTER_API_KEY`            | OpenRouter API 인증 키  |
| `OPENROUTER_MODEL`              | 오류 원인 분석 모델     |
| `OPENROUTER_VERIFICATION_MODEL` | 분석 결과 검증 모델     |

### 6.3. 서버 실행

**① 대시보드 빌드**

프로젝트 루트 디렉터리에서 실행

```bash
cd dashboard
npm ci
npm run build
```

**② 서버 실행**

```bash
cd ../server
npm ci
npm start
```

**③ 외부 접속 환경 구성**

각각 별도의 터미널에서 Cloudflare Tunnel 실행

```bash
# 수강생용 Tunnel
cloudflared tunnel --url http://127.0.0.1:3001
```

```bash
# 조교용 Tunnel
cloudflared tunnel --url http://127.0.0.1:3002
```

외부 접속에는 각 Tunnel에서 발급된 HTTPS 주소 사용

### 6.4. 조교 대시보드 실행

1. 웹 브라우저에서 조교용 HTTPS 주소 접속
2. 사용자 이름(`ta`) 및 `DASHBOARD_ACCESS_CODE` 입력
3. 좌석 배치 설정 및 강의 운영 시작

**현재 테스트용 대시보드**

https://composer-ban-huge-silk.trycloudflare.com

### 6.5. VS Code 확장 프로그램 실행

1. VS Code Marketplace에서 `Lecture Control Student` 검색 및 설치
2. VS Code에서 실습 폴더 열기
3. 수강 방식, 좌석 번호 및 수강생 공통 접속 코드 입력
4. 데이터 공유 동의 및 서버 연결

자동 연결 화면이 표시되지 않는 경우 명령 팔레트(`Ctrl+Shift+P`)에서 `Lecture Control: Connect` 실행

**현재 테스트용 수강생 서버**

https://freebsd-anonymous-smallest-defines.trycloudflare.com

> 현재 테스트 환경은 Cloudflare Quick Tunnel 기반으로 운영되며, Tunnel 재실행 시 접속 주소가 변경될 수 있음.

### 6.6. Chrome 확장 프로그램 실행

## 7. 배포

### 7.1. 서버 및 대시보드 배포

### 7.2. 외부 네트워크 연결

### 7.3. VS Code 확장 프로그램 배포

### 7.4. Chrome 확장 프로그램 배포

## 8. 사용 방법

### 8.1. 조교

### 8.2. 오프라인 수강생

### 8.3. 온라인 수강생

## 9. 보안 및 개인정보 보호

### 9.1. 인증 및 접근 제어

### 9.2. 데이터 수집 및 동의

### 9.3. 데이터 전송 및 저장

### 9.4. AI 분석 데이터 보호

## 10. 테스트

## 11. 개발 로드맵

## 12. 라이선스
