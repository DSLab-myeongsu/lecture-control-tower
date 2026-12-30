import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { createConsoleLogger } from "../shared/console-logger.mjs";
import { parseOptions, usage } from "./load-test/options.mjs";
import { Metrics, directoryBytes, mib, percent } from "./load-test/metrics.mjs";

const logger = createConsoleLogger("LoadTest");
const controller = new AbortController();
let interrupted = false;
function interrupt() {
  if (!interrupted)
    logger.warn("테스트 중단 요청 · 연결 및 임시 데이터 정리 중");
  interrupted = true;
  controller.abort();
}
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);

async function run(options, mode) {
  const { LoadClient } = await import("./load-test/client.mjs");
  const { createWorkspace, createStudents, configureSeats, runStudent } =
    await import("./load-test/workload.mjs");
  const root = await mkdtemp(join(tmpdir(), "lct-load-test-"));
  const metrics = new Metrics();
  const students = createStudents(options.students);
  const workspace = createWorkspace(options);
  const child = fork(
    fileURLToPath(new URL("./load-test/server.mjs", import.meta.url)),
    [root, mode],
    {
      // 상위 프로세스의 Node 옵션과 API 키로 인해 테스트 서버가 외부에 연결되지 않도록 한다.
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) =>
            /^(PATH|SYSTEMROOT|WINDIR|HOME|USERPROFILE|LANG|LC_ALL)$/i.test(
              key,
            ),
          ),
        ),
        TMPDIR: root,
        TEMP: root,
        TMP: root,
      },
      execArgv: [],
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );
  const exited = once(child, "exit");
  let stoppingServer = false;
  // 서버가 부하 도중 비정상 종료하면 장시간 반복 요청하지 않고 즉시 정리한다.
  void exited.then(
    () => {
      if (!stoppingServer) controller.abort();
    },
    () => controller.abort(),
  );
  let client;
  let dashboard;
  let sampleTimer;
  let diskTask = Promise.resolve();
  let sampling = false;
  let latest = { cpu: 0, rss: 0, heap: 0 };
  let peakRss = 0,
    peakHeap = 0,
    peakCpu = 0,
    cpuTotal = 0,
    samples = 0,
    peakDisk = 0,
    disk = 0;
  const start = performance.now();
  let result = false;
  let cleanupFailed = false;
  try {
    const server = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("테스트 서버 시작 시간 초과")),
        15000,
      );
      child.on("message", (message) => {
        if (message.type === "ready") {
          clearTimeout(timer);
          resolve(message);
        }
        if (message.type === "sample") {
          latest = message;
          peakRss = Math.max(peakRss, message.rss);
          peakHeap = Math.max(peakHeap, message.heap);
          peakCpu = Math.max(peakCpu, message.cpu);
          cpuTotal += message.cpu;
          samples++;
        }
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(Error("테스트 서버 종료"));
      });
    });
    const base = "http://127.0.0.1:" + server.port;
    client = new LoadClient({
      base,
      runId: server.runId,
      accessCode: server.accessCode,
      metrics,
      signal: controller.signal,
    });
    logger.info(
      `${mode === "development" ? "개발" : "운영"} 모드 · ${options.profile} · 수강생 ${students.length}명 · ${options.duration}초 · 작업 주기 ${options.interval}ms · 증가 시간 ${options.ramp}초`,
    );
    logger.info(
      `진단 대상 ${options.diagnosisStudents}명 · 학생당 ${options.files}개 × ${options.fileKb}KiB (${mib(options.files * options.fileKb * 1024)}MiB) · 외부 AI 모의 응답`,
    );
    await configureSeats(client, students);
    dashboard = await client.socket(
      "/api/dashboard/socket",
      {},
      "대시보드 실시간 연결",
    );
    const filesystem = await statfs(root);
    const diskLimit = Math.min(
      options.maxDiskMb * 1048576,
      filesystem.bavail * filesystem.bsize * 0.8,
    );
    if (
      options.diagnosisStudents * options.files * options.fileKb * 1024 >
      diskLimit
    )
      throw Error(
        "예상 진단 파일이 안전한 임시 디스크 여유 공간을 초과합니다.",
      );
    logger.info(
      `임시 저장소 보호 한도 ${mib(diskLimit)}MiB (실제 서비스 제한과 무관)`,
    );
    function sampleDisk() {
      if (sampling) return diskTask;
      sampling = true;
      diskTask = directoryBytes(root)
        .then((bytes) => {
          disk = bytes;
          peakDisk = Math.max(peakDisk, bytes);
          if (bytes > diskLimit && !controller.signal.aborted) {
            logger.warn("임시 저장소 보호 한도 초과 · 부하 테스트 중단");
            controller.abort();
          }
        })
        .catch((error) => logger.warn("디스크 측정 실패 · " + error.message))
        .finally(() => {
          sampling = false;
        });
      return diskTask;
    }
    sampleDisk();
    sampleTimer = setInterval(async () => {
      await sampleDisk();
      const total = metrics.total();
      const active = students.filter(
        ({ chrome, editor }) => chrome?.alive && editor?.alive,
      ).length;
      logger.info(
        `경과 ${Math.round((performance.now() - start) / 1000)}초 · 연결 ${active}/${students.length} · 요청 ${total.success}/${total.count} · CPU ${latest.cpu.toFixed(1)}% · RSS ${mib(latest.rss)}MiB · 디스크 ${mib(disk)}MiB`,
      );
    }, 5000);
    const loadStart = performance.now();
    const deadline = loadStart + options.duration * 1000;
    // 두 영역 모두 포함하도록 진단 대상을 고르게 선정한다.
    const selected = new Set(
      Array.from(
        { length: options.diagnosisStudents },
        (_, index) =>
          students[
            options.diagnosisStudents === 1
              ? 0
              : Math.floor(
                  (index * (students.length - 1)) /
                    (options.diagnosisStudents - 1),
                )
          ],
      ),
    );
    await Promise.all(
      students.map(async (student, index) => {
        const normalOffset =
          students.length === 1
            ? 0
            : (options.ramp * 1000 * index) / (students.length - 1);
        // 순간 부하는 소규모 정상 접속 이후 나머지 수강생이 한꺼번에 입장한다.
        const baseline = Math.max(1, Math.ceil(students.length / 5));
        const offset =
          options.profile === "spike"
            ? index < baseline
              ? 0
              : (options.duration * 1000) / 3 +
                Math.min(normalOffset, (options.duration * 1000) / 3)
            : normalOffset;
        if (offset)
          await delay(offset, undefined, { signal: controller.signal }).catch(
            () => {},
          );
        if (controller.signal.aborted) return;
        await runStudent(
          client,
          student,
          workspace,
          { ...options, loadStart },
          deadline,
          selected.has(student),
        );
        student.retained = Boolean(
          student.ready &&
          student.connectionConfirmed &&
          student.chrome?.alive &&
          student.editor?.alive &&
          !student.chrome.interrupted &&
          !student.editor.interrupted,
        );
      }),
    );
    clearInterval(sampleTimer);
    await diskTask;
    disk = await directoryBytes(root);
    peakDisk = Math.max(peakDisk, disk);
    if (disk > diskLimit) {
      logger.warn("임시 저장소 보호 한도 초과");
      controller.abort();
    }
    const elapsed = (performance.now() - loadStart) / 1000;
    const total = metrics.total();
    const retention = students.filter(({ retained }) => retained).length;
    const initialized = students.filter(({ ready }) => ready).length;
    const completed = students.filter(({ complete }) => complete).length;
    const verified = students.reduce(
      (total, student) => total + (student.diagnosisVerified ?? 0),
      0,
    );
    const attempted = students.reduce(
      (total, student) => total + (student.diagnosisAttempted ?? 0),
      0,
    );
    const verifiedStudents = students.filter(
      ({ diagnosisVerified }) => diagnosisVerified,
    ).length;
    const workVerified = students.filter(
      ({ workVerified }) => workVerified,
    ).length;
    const helpVerified = students.filter(
      ({ helpVerified }) => helpVerified,
    ).length;
    const questionVerified = students.filter(
      ({ questionVerified }) => questionVerified,
    ).length;
    const successRate = percent(total.success, total.count);
    const retentionRate = percent(retention, students.length);
    logger.info("──────────── 부하 테스트 결과 ────────────");
    logger.info(
      `실제 실행 ${elapsed.toFixed(1)}초 (설문·진단 완료 대기 포함) · 초기화 ${initialized}/${students.length} · 종료 설문 ${completed}/${students.length}`,
    );
    logger.info(
      `요청 성공률 ${successRate.toFixed(2)}% (${total.success}/${total.count}) · 처리량 ${(total.count / elapsed).toFixed(1)}건/초`,
    );
    logger.info(
      `연결 유지율 ${retentionRate.toFixed(2)}% (${retention}/${students.length}) · 대시보드 수신 이벤트 ${dashboard.received}건`,
    );
    logger.info(
      `진단 이력 전체 파일 검증 ${verified}/${attempted}건 · 대상 ${verifiedStudents}/${options.diagnosisStudents}명 · 파일 본문 일치 확인`,
    );
    logger.info(
      `실습 저장 확인 ${workVerified}/${students.length}명 · 조교 호출 완료 ${helpVerified}명 · 질의응답 확인 ${questionVerified}명`,
    );
    logger.info(
      `서버 CPU 평균 ${(samples ? cpuTotal / samples : 0).toFixed(1)}% / 최대 ${peakCpu.toFixed(1)}% (논리 코어 1개=100%) · 메모리 최대 RSS ${mib(peakRss)}MiB / 메인 Heap ${mib(peakHeap)}MiB · 디스크 관측 최대 ${mib(peakDisk)}MiB`,
    );
    metrics.report((message) => logger.info(message));
    result =
      !controller.signal.aborted &&
      successRate >= options.minSuccess &&
      retentionRate >= options.minRetention &&
      verified === attempted &&
      verifiedStudents === options.diagnosisStudents &&
      workVerified === students.length &&
      completed === students.length &&
      helpVerified > 0 &&
      (students.length === 1 || questionVerified > 0) &&
      dashboard.alive &&
      !dashboard.interrupted;
    logger[result ? "info" : "warn"](
      `판정 · ${result ? "통과" : "실패"} · 성공률 기준 ${options.minSuccess}% · 연결 유지율 기준 ${options.minRetention}%`,
    );
  } finally {
    clearInterval(sampleTimer);
    await diskTask;
    if (client) {
      // 중단 신호와 별개로 반납을 시도하되 서버 종료 시에도 모든 세션을 해제한다.
      const cleanupSignal = AbortSignal.timeout(5000);
      await Promise.allSettled(
        students
          .filter(({ chromeToken }) => chromeToken)
          .map((student) =>
            client.student(
              student,
              "disconnect",
              {},
              false,
              undefined,
              cleanupSignal,
            ),
          ),
      );
      client.close();
    }
    stoppingServer = true;
    if (child.connected) child.send("stop");
    const exit = await Promise.race([
      exited,
      delay(10000, null, { ref: false }),
    ]).catch(() => null);
    if (exit === null) {
      logger.warn("테스트 서버 종료 시간 초과 · 강제 종료");
      child.kill("SIGKILL");
      await exited.catch(() => {});
      cleanupFailed = true;
    } else if (exit[0] !== 0) cleanupFailed = true;
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
    logger.info("가상 세션·소켓·테스트 저장소 정리 완료");
  }
  return result && !cleanupFailed;
}

try {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) console.log(usage);
  else {
    const modes =
      options.mode === "both" ? ["development", "production"] : [options.mode];
    for (const mode of modes) {
      if (controller.signal.aborted) break;
      if (!(await run(options, mode))) process.exitCode = 1;
    }
  }
} catch (error) {
  logger.error("부하 테스트 실패 · " + error.message);
  process.exitCode = 1;
} finally {
  if (interrupted) process.exitCode = 130;
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
}
