# Application Name

## 프로젝트 실행 방법

### 1. 사전 준비

- Node.js 24 이상
- Google Chrome
- Visual Studio Code
- Cloudflared (운영 환경 실행 시 필요)

### 2. 초기 설정

프로젝트 루트 디렉터리에서 실행.

```bash
npm run setup
```

- 프로젝트 전체 의존성 설치
- Python 환경 및 리포트 의존성 설치
- `server/.env` 파일 자동 생성

생성된 `server/.env` 파일의 환경 변수 설정.

```dotenv
# 강의 설정
LECTURE_NAME=AI 에이전트

# 접근 인증 (서로 다른 값으로 설정)
STUDENT_ACCESS_CODE=
DASHBOARD_ACCESS_CODE=
INSTRUCTOR_ACCESS_CODE=

# AI 오류 분석
OPENROUTER_API_KEY=

# 개인화 리포트 생성
REPORT_OPENROUTER_API_KEY=
TAVILY_API_KEY=

# Cloudflare Named Tunnel (운영 환경)
CLOUDFLARE_TUNNEL_TOKEN=
```

- 수강생 및 대시보드 접근 코드 필수 설정
- 강사 접근 코드는 강사 기능 사용 시 설정
- API 키 및 Tunnel 토큰은 별도 전달

### 3. 개발 환경

```bash
npm run dev
```

- 대시보드: http://localhost:5173/dashboard/
- 서버: http://localhost:3000
- 소스 코드 변경 감지 및 자동 빌드
- Chrome 확장 프로그램의 접속 환경을 `development`로 설정
- Cloudflare Tunnel 불필요

Chrome 확장 프로그램의 서비스 워커 콘솔에서 접속 환경 변경.

```javascript
await lctSetEnvironment("development");
```

### 4. 운영 환경

Cloudflared 설치 후 `server/.env`에 Named Tunnel 토큰 설정.

```dotenv
CLOUDFLARE_TUNNEL_TOKEN=발급받은_토큰
```

Cloudflare Named Tunnel이 이미 서비스로 실행 중이라면 토큰 설정 생략 가능.

```bash
npm run build
npm run start
```

- 대시보드: http://localhost:3000/dashboard/
- 외부 접속 주소: https://dslab-teaching-assistant.com
- Cloudflare Named Tunnel 자동 연결
- Chrome 확장 프로그램의 접속 환경을 `production`으로 설정

```javascript
await lctSetEnvironment("production");
```

※ 동일한 Named Tunnel을 사용하는 운영 환경은 동시에 실행하지 않도록 주의.

### 5. 확장 프로그램 설치

#### Chrome 확장 프로그램

1. `chrome://extensions` 접속
2. 개발자 모드 활성화
3. '압축해제된 확장 프로그램을 로드합니다' 선택
4. 다음 디렉터리 선택

```text
extension/chrome-extension/.output/chrome-mv3/
```

#### VS Code 확장 프로그램

운영 빌드(`npm run build`) 후 생성된 VSIX 파일 설치.

```bash
code --install-extension extension/vscode-extension/dist/lecture-control-tower.vsix
```

### 6. 기타 명령어

```bash
npm run test     # 전체 테스트 실행
npm run format   # 코드 포맷팅
```

서버 종료: `Ctrl + C`

### 7. 주의 사항

- `server/.env` 파일은 GitHub에 업로드하지 않도록 주의.
- API 키 및 Cloudflare Tunnel 토큰 외부 노출 금지.
- Cloudflare Named Tunnel의 연결 대상은 `http://127.0.0.1:3000`으로 설정.
- 운영 환경에서 코드 변경 시 재빌드 필요.
- 단순 서버 재시작 시 재빌드 및 확장 프로그램 재설치 불필요.
