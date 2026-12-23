# Lecture Control Student

Chrome 확장 프로그램과 연동하는 VS Code 수강생 실습 모니터링 확장 프로그램.

## 개발 및 배포

프로젝트 루트에서 `npm run setup`, `npm run dev` 순서로 실행. Chrome의 VS Code 연결 및 실습 정보 공유 동의 시 개발용 `test-workspace`를 Extension Development Host로 실행하고 자동 연동.

개별 개발: VS Code에서 `extension/vscode-extension` 폴더를 열고 Ctrl+F5 실행. Chrome 접속 및 연동 요청을 기다리는 방식.

배포: 서버 주소 설정 없이 아래 명령으로 VSIX 생성. Chrome에서 전달하는 현재 Cloudflare Quick Tunnel HTTPS 주소를 검증하고, 사용자가 확인한 후 일회성 티켓으로 연동. Chrome 연동 페이지의 VS Code 열기 버튼으로 일반 데스크톱 VS Code의 기존 창 또는 새 창 활성화. 새 터널 주소 사용 시 VSIX 재배포 불필요.

```powershell
npm --prefix extension/vscode-extension run package
```

## 주요 기능 및 정책

- 좌석 등록, 공통 접속 코드 입력, 실습 정보 및 외부 AI 분석 동의는 Chrome에서만 진행.
- 서버가 발급한 만료 시간 및 좌석·클라이언트·서버 실행 범위가 적용된 일회성 편집기 연결 티켓으로 연동.
- 개발 호스트는 `http://localhost:3000`, 운영 호스트는 `https://*.trycloudflare.com`의 단일 호스트 주소만 허용.
- 공유에 동의한 신뢰 작업 공간에서 파일 저장, 오류, 조교 호출 등 이벤트 기반 선별 수집.
- 스냅샷은 제한된 로컬 대기열에 보관하고 서버 저장 확인 후 정리. 연결 상태 및 동의 범위를 벗어난 데이터 전송 방지.
- VS Code 종료 또는 연결 해제 시 편집기 연결만 중단. Chrome 좌석은 유지되며 Chrome에서 다시 연동 가능.
- 온라인 수강생은 VS Code 연결 후 실시간 화면 공유 가능. 화면 선택과 공유 종료는 수강생이 직접 수행.
- 외부 AI 분석은 별도 동의가 있는 경우에만 실행.

## 검증

```powershell
npm --prefix extension/vscode-extension test
```

수집 범위 및 제한, 통신·인증 정책은 [프로젝트 정책](../../docs/POLICY.md) 참조.
