# 실습 도우미 · Windows

## 로컬 실행

| 실행 파일                 | 수강생 서버             | 조교 대시보드            |
| ------------------------- | ----------------------- | ------------------------ |
| `start-unified-local.cmd` | `http://127.0.0.1:3000` | `http://127.0.0.1:5175/` |
| `start-capture-test.cmd`  | `http://127.0.0.1:3100` | `http://127.0.0.1:5175/` |

두 모드 모두 5175 사용. 모드 전환 시 기존 대시보드 종료.

1. 루트에서 PowerShell 실행. 3000번용 빌드는 `.\build-capture-test.ps1 -UnifiedLocal`, 3100번용 빌드는 `.\build-capture-test.ps1` 사용.
2. 3000번 모드 기준 `floating-client/dist/LectureHelper-Local-<버전>.exe` 실행. 빈 현장 좌석 선택 후 조교 접속 코드 입력.
3. VS Code 연동 확인 시 명령 팔레트의 **Extensions: Install from VSIX...**에서 `student-extension/dist/lecture-control-student-<버전>.vsix` 설치. 플로팅에서 **VS Code 실습 정보 공유** 선택 후 같은 PC의 VS Code를 열면 자동 연결. 임의의 실습 폴더 열기 및 신뢰 설정 후 대시보드의 **해당 좌석 → VS Code 작업 상태**에서 자료 수신 확인.

사전 설문은 Chrome에서 열리며 좌석 번호 자동 입력. 로컬 기본 설문은 데이터 분석(`http://127.0.0.1:8100/survey`). [설문·평가 관리](http://127.0.0.1:5175/#seminar-admin).

## 개발 환경

- Node.js 24, npm, Python 3.11 및 uv 준비. Windows 플로팅 실행에는 Edge WebView2 필요.
- `server`, `dashboard`, `student-extension`에서 각각 `npm ci` 실행.
- `server/.env.example`을 `server/.env`로 복사. 로컬 테스트는 `STUDENT_ACCESS_CODE=1234`, `HOST=127.0.0.1`, `PORT=3000`, `TUNNEL_PORT=0`, `DASHBOARD_TUNNEL_PORT=0` 설정. 접속 시 `server/.env`에 설정한 코드 사용.
- `floating-client`에서 `uv venv --python 3.11 .venv`, `uv pip install --python .venv\Scripts\python.exe -r requirements.txt` 실행.

## 배포 설정

- 수강생 PC에서 접근 가능한 공용 HTTPS 주소를 `LCT_SERVER_URL`과 VS Code의 `lectureControl.serverUrl`에 동일하게 설정.
- 수업별 사전 설문 주소는 플로팅 실행 환경의 `LCT_SURVEY_URL`에 지정.
- 통합 VSIX에서 `lectureControl.floatingAuto` 기본 활성화. 기존 사용자 설정이 있으면 해당 설정 우선.
