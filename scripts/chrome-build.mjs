// 이전 실행의 환경 변수가 다른 빌드에 섞이지 않도록 명시적으로 덮어쓴다.
export function chromeBuildEnvironment({
  publicUrl = "",
  launchToken = "",
  environment = process.env,
} = {}) {
  return {
    ...environment,
    VITE_STUDENT_SERVER_URL: publicUrl,
    VITE_DEV_LAUNCH_TOKEN: publicUrl ? "" : launchToken,
  };
}
