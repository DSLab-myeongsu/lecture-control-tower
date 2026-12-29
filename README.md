# Application Name

## 프로젝트 실행 방법

### 1. 사전 준비

- Node.js 24 이상
- Google Chrome
- Visual Studio Code
- Cloudflared (운영 환경)

### 2. 초기 설정

프로젝트 루트 디렉터리에서 다음 명령 실행.

```bash
npm run setup
```

- 프로젝트 의존성 설치
- Python 환경 및 리포트 의존성 설치
- `server/.env` 파일 자동 생성

`server/.env` 파일의 환경 변수 설정.

```dotenv
# 강의 설정
LECTURE_NAME=AI Agent

# 접근 인증
STUDENT_ACCESS_CODE=
DASHBOARD_ACCESS_CODE=
INSTRUCTOR_ACCESS_CODE=

# AI 오류 분석
OPENROUTER_API_KEY=

# 개인화 리포트 생성
REPORT_OPENROUTER_API_KEY=
TAVILY_API_KEY=

# Cloudflare Named Tunnel
CLOUDFLARE_TUNNEL_TOKEN=
```

### 3. 개발 환경

#### 3.1. 프로젝트 실행

```bash
npm run dev
```

- 서버: http://127.0.0.1:3000
- 대시보드: http://localhost:5173/dashboard/
- 소스 코드 변경 감지 및 개발용 자동 빌드
- Cloudflare Tunnel 연결 불필요

#### 3.2. Chrome 확장 프로그램 설치

1. `chrome://extensions` 접속
2. 개발자 모드 활성화
3. 압축해제된 확장 프로그램 로드
4. 다음 디렉터리 선택

```text
extension/chrome-extension/.output/development/chrome-mv3/
```

#### 3.3. VS Code 확장 프로그램 설치

```bash
npm run build
code --install-extension extension/vscode-extension/dist/lecture-control-tower.vsix
```

- 최초 연동 시 `test-workspace` 자동 실행
- VS Code 확장 코드 자체를 디버깅하려면 `extension/vscode-extension/`을 열고 `F5` 실행
- 일반 VS Code 창에서 변경된 확장 기능을 테스트하려면 VSIX 재빌드 및 재설치

### 4. 운영 환경

#### 4.1. 프로젝트 빌드 및 실행

```bash
npm run build
npm run start
```

- 로컬 대시보드: http://localhost:3000/dashboard/
- 외부 접속 주소: https://dslab-teaching-assistant.com
- Cloudflare Named Tunnel 자동 연결
- Named Tunnel 연결 대상: `http://127.0.0.1:3000`

Cloudflare Named Tunnel이 이미 서비스로 실행 중인 경우 Tunnel 토큰 설정 생략 가능.

#### 4.2. Chrome 확장 프로그램 설치

1. `chrome://extensions` 접속
2. 개발자 모드 활성화
3. 압축해제된 확장 프로그램 로드
4. 다음 디렉터리 선택

```text
extension/chrome-extension/.output/chrome-mv3/
```

#### 4.3. VS Code 확장 프로그램 설치

```bash
code --install-extension extension/vscode-extension/dist/lecture-control-tower.vsix
```

- 개발 환경과 동일한 VSIX 사용
- 기존 VS Code 창과 자동 연동
- 연동 가능한 창이 없으면 새로운 VS Code 창 실행

#### 4.4. 프로젝트 재실행

운영용 빌드 결과물에 변경 사항이 없다면 다음 명령만 실행.

```bash
npm run start
```

### 5. 주요 명령어

| 명령어           | 설명                                     |
| ---------------- | ---------------------------------------- |
| `npm run setup`  | 초기 환경 설정 및 의존성 설치            |
| `npm run dev`    | 개발 환경 실행 및 변경 감시              |
| `npm run build`  | 운영용 빌드 및 VSIX 패키징               |
| `npm run start`  | 기존 운영용 빌드를 활용한 운영 환경 실행 |
| `npm run test`   | 전체 테스트 실행                         |
| `npm run format` | 코드 포맷팅                              |
| `Ctrl + C`       | 실행 중인 프로젝트 종료                  |

### 6. 주의 사항

- 개발용 및 운영용 빌드 결과물의 독립적인 관리
- Chrome 확장 프로그램의 별도 환경 전환 설정 불필요
- 개발용 및 운영용 Chrome 확장 프로그램 동시 활성화 금지
- 단순 서버 재시작 시 재빌드 및 확장 프로그램 재설치 불필요
- 운영용 빌드 대상 소스 코드 변경 시 재빌드 필요
- 동일한 Cloudflare Named Tunnel을 사용하는 운영 환경 동시 실행 금지
- `.env` 파일, API 키 및 Tunnel 토큰 외부 노출 금지
