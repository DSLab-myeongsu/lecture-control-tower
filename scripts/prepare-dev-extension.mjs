// 확장 설치 실패가 서버 및 대시보드 실행을 차단하지 않도록 분리한다.
export async function prepareDevelopmentExtension({ packageExtension, installExtension, warn = console.warn }) {
  try {
    await packageExtension();
    const installation = installExtension();
    if (installation.error || installation.status !== 0) {
      throw new Error(installation.error?.message ?? installation.signal ?? `exit ${installation.status}`);
    }
    return true;
  } catch (error) {
    warn(`VS Code 개발 확장 준비 실패: ${error.message}. 서버는 계속 실행됩니다. VS Code 연동 전 확장 설치 상태를 확인하세요.`);
    return false;
  }
}
