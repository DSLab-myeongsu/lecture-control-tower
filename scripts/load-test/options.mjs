import { parseArgs } from "node:util";

const profiles = {
  normal: {
    students: 30,
    duration: 60,
    interval: 2000,
    ramp: 10,
    diagnosisStudents: 2,
    files: 12,
    fileKb: 128,
  },
  peak: {
    students: 72,
    duration: 120,
    interval: 500,
    ramp: 10,
    diagnosisStudents: 4,
    files: 64,
    fileKb: 256,
  },
  spike: {
    students: 72,
    duration: 60,
    interval: 300,
    ramp: 0,
    diagnosisStudents: 4,
    files: 24,
    fileKb: 128,
  },
  soak: {
    students: 30,
    duration: 3600,
    interval: 3000,
    ramp: 20,
    diagnosisStudents: 2,
    files: 12,
    fileKb: 128,
  },
};
export const usage = `사용법: npm run test:load -- [옵션]
  --profile normal|peak|spike|soak  부하 유형 (기본 normal)
  --mode development|production|both  서버 실행 모드 (기본 development)
  --students N            가상 수강생 수 (1~500)
  --duration N            본 부하 시간(초, 1~86400)
  --interval N            수강생별 작업 주기(ms, 100~10000)
  --ramp N                접속 증가 시간(초, 0~3600)
  --diagnosis-students N  전체 파일 진단 대상 수 (0~수강생 수)
  --files N               진단 대상당 실습 파일 수 (1~10000)
  --file-kb N             실습 파일당 크기(KiB, 1~8192)
  --snapshot-kb N         일반 실습 스냅샷 소스 크기(KiB, 기본 4)
  --diagnosis-every N     반복 진단 주기(초, 0=1회, soak 기본 300)
  --diagnosis-timeout N   진단 완료 대기 상한(초, 1~3600, 기본 300)
  --max-disk-mb N         임시 저장소 보호 한도(MiB, 기본 4096)
  --min-success N         최소 요청 성공률(%, 기본 95)
  --min-retention N       최소 연결 유지율(%, 기본 95)
  --help                  도움말
모든 요청은 독립적인 로컬 테스트 서버로만 전송됩니다.`;

export function parseOptions(args) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: Object.fromEntries([
      ...[
        "profile",
        "mode",
        "students",
        "duration",
        "interval",
        "ramp",
        "diagnosis-students",
        "files",
        "file-kb",
        "snapshot-kb",
        "diagnosis-every",
        "diagnosis-timeout",
        "max-disk-mb",
        "min-success",
        "min-retention",
      ].map((key) => [key, { type: "string" }]),
      ["help", { type: "boolean" }],
    ]),
  });
  if (values.help) return { help: true };
  const profile = values.profile ?? "normal";
  const mode = values.mode ?? "development";
  if (!Object.hasOwn(profiles, profile)) throw Error("지원하지 않는 부하 유형");
  if (!["development", "production", "both"].includes(mode))
    throw Error("지원하지 않는 서버 모드");
  const defaults = profiles[profile];
  function integer(key, fallback, min, max) {
    const value = values[key] === undefined ? fallback : Number(values[key]);
    if (!Number.isSafeInteger(value) || value < min || value > max)
      throw Error(`--${key}: ${min}~${max} 사이 정수 필요`);
    return value;
  }
  const students = integer("students", defaults.students, 1, 500);
  const duration = integer("duration", defaults.duration, 1, 86400);
  const options = {
    profile,
    mode,
    students,
    duration,
    interval: integer("interval", defaults.interval, 100, 10000),
    ramp: integer(
      "ramp",
      Math.min(defaults.ramp, Math.floor(duration / 2)),
      0,
      duration - 1,
    ),
    diagnosisStudents: integer(
      "diagnosis-students",
      Math.min(students, defaults.diagnosisStudents),
      0,
      students,
    ),
    files: integer("files", defaults.files, 1, 10000),
    fileKb: integer("file-kb", defaults.fileKb, 1, 8192),
    snapshotKb: integer("snapshot-kb", 4, 1, 8192),
    diagnosisEvery: integer(
      "diagnosis-every",
      profile === "soak" ? 300 : 0,
      0,
      86400,
    ),
    diagnosisTimeout: integer("diagnosis-timeout", 300, 1, 3600),
    maxDiskMb: integer("max-disk-mb", 4096, 32, 1048576),
    minSuccess: integer("min-success", 95, 0, 100),
    minRetention: integer("min-retention", 95, 0, 100),
  };
  // 상세 이력 조회는 전체 JSON을 반환하므로 실행 도구 자체의 메모리 과부하를 방지한다.
  if (options.diagnosisStudents && options.files * options.fileKb > 256 * 1024)
    throw Error(
      "부하 테스트의 학생당 진단 검증 데이터는 최대 256MiB입니다. 실제 서비스의 수집 제한과는 별개입니다.",
    );
  if (
    (options.diagnosisStudents * options.files * options.fileKb) / 1024 >
    options.maxDiskMb
  )
    throw Error("예상 진단 파일 용량이 임시 저장소 보호 한도를 초과합니다.");
  return options;
}
