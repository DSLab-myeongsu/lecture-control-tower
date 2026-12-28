# 개인화 리포트

강의 전 설문의 산업, 직무, 경험에 맞춘 실무 적용 리포트를 만드는 기능입니다. 조교가 대시보드에서 승인하면 수강생에게 줄 PDF가 만들어집니다.

## 팀 서비스와 연결되는 곳

| 위치                             | 역할                                                                   |
| -------------------------------- | ---------------------------------------------------------------------- |
| `server/data/survey`             | 제출된 강의 전 설문을 읽습니다. 수정하지 않습니다.                     |
| `server/src/survey/questions.js` | 산업, 직무 등 설문 문항을 읽습니다. 문항이 바뀌면 자동으로 따라갑니다. |
| `server/.env`                    | 키와 설정을 읽습니다.                                                  |
| `server/src/http/reports.js`     | 대시보드의 요청을 이 기능의 3939번 포트로 전달합니다.                  |
| `server/src/http/handouts.js`    | 강의 후 설문을 제출한 수강생에게 추가 자료 PDF를 전달합니다.           |
| `dashboard/src/features/reports` | 리포트 승인 화면과 강의 자료 관리 화면입니다.                          |
| `scripts/reports.mjs`            | 리포트 기능을 설치하고, 서비스와 함께 켜고 끕니다.                     |

리포트 기능이 꺼지거나 오류가 나도 나머지 서비스는 그대로 동작합니다.

## 실행

Python 환경 및 의존성은 uv로 관리하며, PDF 생성에는 Chrome 또는 Edge가 필요합니다. 프로젝트 루트에서 아래 명령을 실행하면 리포트 기능도 함께 설치되고 켜집니다.

```powershell
npm run setup
npm run dev
```

`npm run setup`에서는 다음 작업을 수행합니다.

- uv 설치 여부 확인 및 사용자 동의 후 운영체제별 자동 설치(Windows: PowerShell, macOS/Linux: 셸).
- `uv sync --locked` 실행으로 Python 3.11 이상 및 `report/.venv` 환경 준비. 호환 Python이 없으면 uv에서 자동 설치.
- `pyproject.toml`에 선언된 의존성을 `uv.lock`에 기록된 버전으로 설치.
- uv 설치 거부, 비대화형 환경에서 uv 미설치 또는 설치 실패 시 리포트 설치만 건너뜀.

uv가 미설치된 비대화형 환경에서는 [uv 공식 설치 안내](https://docs.astral.sh/uv/getting-started/installation/)에 따라 먼저 설치합니다. 의존성 변경은 `report/`에서 `uv add <패키지>` 또는 `uv remove <패키지>`를 사용하며, `pyproject.toml`과 `uv.lock`을 함께 관리합니다.

운영에서는 최초 `npm run build` 이후 `npm run start`로 리포트 기능과 서버를 함께 실행합니다. 리포트의 의존성 설치는 `npm run setup`에서만 수행합니다.

리포트 기능이 종료되면 이 기능만 자동으로 다시 켜집니다. `server/.env`를 바꾼 뒤에는 서비스를 껐다가 다시 켜야 합니다. 승인했거나 승인을 기다리는 리포트는 `report/output`에 남아 있으므로 다시 만들지 않습니다.

## 강의 자료

강의 자료는 공개 저장소에 올리지 않으므로 `report/data/lectures` 폴더를 직접 복사합니다. 폴더가 없으면 대시보드의 **강의 자료 관리**에서 PDF로 등록합니다.

## 설정

`server/.env`에 적습니다. 아래 6개는 `server/.env.example`에 있습니다.

| 이름                        | 설명                                                               |
| --------------------------- | ------------------------------------------------------------------ |
| `REPORT_OPENROUTER_API_KEY` | 리포트 전용 키. 비우면 `OPENROUTER_API_KEY`를 사용합니다.          |
| `TAVILY_API_KEY`            | 웹 검색 키. 한도를 넘거나 접속하지 못하면 무료 검색으로 바꿉니다.  |
| `REPORT_LLM_MODEL`          | 리포트를 쓰는 모델                                                 |
| `REPORT_VERIFY_MODEL`       | 리포트를 검증하는 모델. 쓰는 모델과 다른 회사의 모델을 사용합니다. |
| `REPORT_PARALLEL`           | 동시에 만드는 리포트 수                                            |
| `REPORT_MAX_TOTAL_USD`      | 한 번 켤 때 쓸 수 있는 전체 모델 비용(달러)                        |

필요할 때만 추가하는 설정입니다.

| 이름                      | 기본값 | 설명                                                                                          |
| ------------------------- | ------ | --------------------------------------------------------------------------------------------- |
| `REPORT_MAX_COST_USD`     | 0.5    | 리포트 하나의 모델 비용 상한(달러)                                                            |
| `REPORT_MAX_LECTURE_USD`  | 1      | 강의 자료 하나를 정리하는 비용 상한(달러)                                                     |
| `REPORT_REVIEW_ALL`       | yes    | `no`이면 문제가 있거나 출처가 1곳인 리포트만 승인을 기다립니다.                               |
| `REPORT_MAX_SOURCE_YEARS` | 2      | 근거로 사용할 자료의 기간(년)                                                                 |
| `REPORT_CHECK_DAYS`       | 14     | 저장된 조사에 새 자료가 있는지 확인하는 간격(일)                                              |
| `REPORT_SURVEY_DAYS`      | 1      | 며칠 전 설문까지 사용할지                                                                     |
| `REPORT_DOWNLOAD_DAYS`    | 1      | 강의 후 설문을 낸 날부터 며칠 동안 추가 자료를 내려받을 수 있는지. 1이면 그날 자정까지입니다. |
| `REPORT_SCREEN_PORT`      | 3939   | 팀 서버와 연결하는 포트                                                                       |
| `REPORT_WRITE_MODEL`      | 자동   | 리포트 본문 작성에만 별도로 사용할 모델(비우면 `REPORT_LLM_MODEL` 사용)                        |
| `REPORT_RETENTION_DAYS`   | 14     | 차단 이력·미완성 초안·조사 캐시 및 배포 PDF를 보존하는 기간(일)                                |
| `REPORT_BROWSER_PATH`     | 자동   | PDF를 만드는 Chrome 또는 Edge의 위치                                                          |

## 폴더

| 위치                                 | 역할                                                                     |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `cli.py`                             | 리포트 기능을 켭니다.                                                    |
| `pyproject.toml`, `uv.lock`          | Python 버전과 의존성을 관리합니다.                                       |
| `app/service.py`, `app/intake.py`    | 설문을 읽고 리포트를 차례로 만듭니다.                                    |
| `app/persona.py`, `app/questions.py` | 설문 답을 그룹과 수준으로 바꿉니다.                                      |
| `app/download.py`                    | 수강생에게 줄 리포트나 요약본을 찾습니다.                                |
| `app/research`                       | 웹에서 근거를 찾고 평가합니다.                                           |
| `app/report`                         | 리포트를 쓰고 검증하고 PDF로 만듭니다.                                   |
| `app/lecture`                        | 강의 자료를 읽고 정리합니다.                                             |
| `app/dashboard`                      | 대시보드의 두 화면에 데이터를 제공합니다.                                |
| `app/providers`                      | AI 모델, 검색, 웹 페이지에 연결합니다.                                   |
| `prompts`                            | AI에게 주는 지시문입니다.                                                |
| `templates`                          | 리포트의 디자인과 글꼴입니다.                                            |
| `output`                             | 저장된 리포트와 PDF입니다. 자동으로 만들어지며 저장소에 올리지 않습니다. |
