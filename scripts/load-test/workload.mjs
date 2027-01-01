import { randomUUID, createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { CHUNK_BYTES } from "../../server/src/http/chunkUploads.js";
import {
  COURSES,
  evaluationQuestions,
} from "../../server/src/survey/questions.js";

import {
  ZERO_ONLINE_NUMBER,
  formatOnlineCode,
} from "../../shared/seat-number.mjs";

const course = COURSES.find(({ slug }) => slug === "ai-agents");
const summary = (isError) => ({
  schemaVersion: 1,
  summaryOnly: true,
  capturedAt: new Date().toISOString(),
  environment: {},
  workspace: {},
  diagnostics: { counts: { errors: isError ? 1 : 0 } },
  execution: {},
  extensions: {},
});
const consent = { workSharingAllowed: true, aiAnalysisAllowed: true };

// 동일한 내용 버전을 청크마다 유지하며 20개씩 목록, 32KiB씩 파일 본문을 반환한다.
export function createWorkspace(options) {
  const files = Array.from(
    { length: options.files },
    (_, index) => `lab/file-${String(index).padStart(5, "0")}.py`,
  );
  const line = "print('load-test practice file')\n";
  const content = line
    .repeat(Math.ceil((options.fileKb * 1024) / line.length))
    .slice(0, options.fileKb * 1024);
  const versions = new Map();
  function contentFor(file) {
    const prefix = "# " + file + "\n";
    return prefix + content.slice(prefix.length);
  }
  function versionFor(file) {
    if (!versions.has(file))
      versions.set(
        file,
        createHash("sha256").update(contentFor(file)).digest("hex"),
      );
    return versions.get(file);
  }
  const fileSet = new Set(files);
  const snapshotContent = line
    .repeat(Math.ceil((options.snapshotKb * 1024) / line.length))
    .slice(0, options.snapshotKb * 1024);
  return {
    files,
    contentFor,
    versionFor,
    snapshotContent,
    snapshotLines: snapshotContent.split("\n").length,
    result(job) {
      if (job.name === "find_workspace_files") {
        const offset = job.args.offset ?? 0;
        const end = Math.min(offset + 20, files.length);
        return {
          ok: true,
          data: {
            files: files.slice(offset, end),
            folders: ["lab"],
            nextOffset: end < files.length ? end : null,
          },
        };
      }
      if (job.name === "read_source_file" && fileSet.has(job.args.file)) {
        const offset = job.args.dashboardOffset ?? 0;
        const fileContent = contentFor(job.args.file);
        const end = Math.min(offset + 32768, fileContent.length);
        return {
          ok: true,
          data: {
            file: job.args.file,
            format: "text",
            version: versionFor(job.args.file),
            offset,
            content: fileContent.slice(offset, end),
            nextOffset: end < fileContent.length ? end : null,
          },
        };
      }
      return { ok: false, error: "모의 도구에서 지원하지 않는 요청" };
    },
  };
}

export function createStudents(count) {
  const onlineCount = count === 1 ? 0 : Math.max(1, Math.floor(count / 5));
  const onsiteCount = count - onlineCount;
  return Array.from({ length: count }, (_, index) => {
    const online = index >= onsiteCount;
    const number = online ? index - onsiteCount + 1 : index + 1;
    return {
      clientId: randomUUID(),
      hostId: randomUUID(),
      number,
      online,
      connected: false,
      complete: false,
    };
  });
}

export async function configureSeats(client, students) {
  const snapshot = await client.get("snapshot");
  const layout = snapshot.events.find(
    ({ event }) => event === "seat-layout",
  ).payload;
  const indexSeatIds = (positions) =>
    new Map(
      positions.map(({ id, seatNumber }) => [
        `${id.split("-")[0]}-${seatNumber}`,
        id,
      ]),
    );
  const existingIds = indexSeatIds(layout.seatPositions);
  let nextSeatId = layout.nextSeatId;
  const seatPositions = students.map((student) => {
    const prefix = student.online ? "online" : "seat";
    // 표시 번호와 고유 ID를 구분하고, 신규 ID는 서버의 공용 발급 번호부터 사용한다.
    const id =
      existingIds.get(`${prefix}-${student.number}`) ??
      (student.online
        ? existingIds.get(`online-${ZERO_ONLINE_NUMBER + student.number}`)
        : undefined) ??
      `${prefix}-${nextSeatId++}`;
    return {
      id,
      row: Math.floor((student.number - 1) / 10),
      column: ((student.number - 1) % 10) + (student.online ? 11 : 0),
    };
  });
  const updatedLayout = await client.dashboard("seat-layout", {
    ...layout,
    gridRows: Math.max(2, ...seatPositions.map(({ row }) => row + 2)),
    gridColumns: 22,
    nextSeatId,
    seatPositions,
  });
  // 서버가 확정한 표시 번호와 ID로 이후 접속 및 실시간 통신을 수행한다.
  const assignedIds = indexSeatIds(updatedLayout.seatPositions);
  for (const student of students) {
    // 온라인 좌석은 수강생이 접속할 때 입력한 번호로 배정된다.
    if (student.online) continue;
    const seatId = assignedIds.get(`seat-${student.number}`);
    if (!seatId) throw Error(`가상 좌석 배정 실패 · seat-${student.number}`);
    student.seatId = seatId;
  }
}

async function survey(client, student, evaluation = false) {
  const path = "/surveys/" + course.slug;
  const fields = {
    seat: student.online
      ? formatOnlineCode(student.number)
      : String(student.number),
    seat_area: student.online ? "online" : "onsite",
    run_id: client.runId,
  };
  const headers = {
    "content-type": "application/x-www-form-urlencoded",
    origin: client.base,
  };
  const html = evaluation
    ? await client.request("강의 후 설문 열기", path + "/evaluation/start", {
        method: "POST",
        headers,
        body: new URLSearchParams(fields),
        text: true,
      })
    : await client.request(
        "강의 전 설문 열기",
        path + "/survey?" + new URLSearchParams(fields),
        { text: true },
      );
  const hidden = (key) =>
    new RegExp(`name="${key}" value="([^"]*)"`).exec(html)?.[1];
  const submissionId = hidden("submission_id");
  if (!submissionId) throw Error("설문 제출 ID 누락");
  const form = {
    ...fields,
    submission_id: submissionId,
    survey_round: hidden("survey_round") ?? "1",
    run_id: hidden("run_id") ?? client.runId,
    ...Object.fromEntries(
      (evaluation ? evaluationQuestions(course) : course.questions)
        .filter(({ options }) => options.length)
        .map(({ key }) => [key, "0"]),
    ),
  };
  await client.request(
    evaluation ? "강의 후 설문 응답" : "강의 전 설문 응답",
    path + (evaluation ? "/evaluation" : "/survey"),
    {
      method: "POST",
      headers,
      body: new URLSearchParams(form),
      expected: 303,
      text: true,
    },
  );
  await student.chrome.rpc(student, "chrome/state", {
    [evaluation ? "postSurveySubmissionId" : "surveySubmissionId"]:
      submissionId,
  });
}

async function setupStudent(client, student) {
  const registration = await client.student(student, "connect", {
    chromeOwner: true,
    seatNumber: student.number,
    attendanceMode: student.online ? "online" : "onsite",
  });
  student.seatId = registration.seatId;
  student.chromeToken = registration.sessionToken;
  student.connected = true;
  student.chrome = await client.socket(
    "/api/student/companion-socket",
    client.headers(student),
    "Chrome 실시간 연결",
  );
  await student.chrome.rpc(student, "chrome/state");
  const { ticket } = await client.student(
    student,
    "chrome/editor-ticket",
    consent,
  );
  const paired = await client.student(student, "editor/pair", {}, true, ticket);
  student.editorToken = paired.sessionToken;
  student.editor = await client.socket(
    "/api/student/socket",
    client.headers(student, student.editorToken, true),
    "VS Code 실시간 연결",
  );
  await student.editor.rpc(student, "heartbeat", consent);
  await survey(client, student);
}

async function workSync(client, student, workspace, isError) {
  const snapshotId = randomUUID();
  const file = workspace.files[0];
  const capturedAt = new Date().toISOString();
  const content = isError
    ? "print(undefined_variable)"
    : workspace.snapshotContent;
  const snapshot = {
    dashboardVersion: 1,
    id: snapshotId,
    capturedAt,
    trigger: isError ? "diagnostic_error" : "file_saved",
    sources: [
      {
        file,
        content,
        startLine: 1,
        totalLines: isError ? 1 : workspace.snapshotLines,
      },
    ],
    diagnostics: isError
      ? [
          {
            file,
            severity: "errors",
            line: 1,
            message: "NameError: undefined_variable",
          },
        ]
      : [],
    terminalExecutions: [
      {
        executionId: randomUUID(),
        at: capturedAt,
        command: "python lab/file-00000.py",
        exitCode: isError ? 1 : 0,
        output: isError ? "NameError: undefined_variable" : "실습 실행 완료",
      },
    ],
  };
  let payload = { workSnapshots: [snapshot] };
  const bytes = Buffer.from(JSON.stringify(snapshot));
  // 실제 확장 프로그램의 이진 업로드 및 커밋 경로를 큰 스냅샷에 사용한다.
  if (bytes.length >= 256 * 1024) {
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      const chunk = bytes.subarray(offset, offset + CHUNK_BYTES);
      const result = await client.request(
        "수강생/work:chunk",
        "/api/student/work:chunk",
        {
          method: "POST",
          body: chunk,
          headers: {
            ...client.headers(student, student.editorToken, true),
            "Content-Type": "application/octet-stream",
            "X-LCT-Action-Id": randomUUID(),
            "X-LCT-Upload-Id": snapshotId,
            "X-LCT-Offset": String(offset),
            "X-LCT-Total-Bytes": String(bytes.length),
          },
        },
      );
      if (result.receivedBytes !== offset + chunk.length)
        throw Error("실습 파일 청크 저장 확인 실패");
    }
    payload = { uploadId: snapshotId };
  }
  const result = await client.student(
    student,
    "work:sync",
    { ...consent, ...payload, telemetry: summary(isError) },
    true,
  );
  if (!result.acknowledgedSnapshotIds?.includes(snapshotId))
    throw Error("실습 스냅샷 저장 확인 실패");
  student.workVerified = true;
  return snapshotId;
}

async function diagnose(client, student, workspace, snapshotId, options) {
  return client.metrics.measure("검증/진단 전체 수집·저장", async () => {
    const list = await client.get(
      `work-snapshots?seatId=${student.seatId}&view=list`,
      "실습 이력 조회",
    );
    const deadline = performance.now() + options.diagnosisTimeout * 1000;
    let analysis;
    while (!analysis) {
      try {
        analysis = await client.dashboard("error-analysis", {
          seatId: student.seatId,
          snapshotId,
        });
      } catch (error) {
        if (
          !error.message.startsWith("HTTP 429") ||
          performance.now() >= deadline
        )
          throw error;
        await student.chrome.rpc(student, "chrome/state");
        await student.editor.rpc(student, "heartbeat", consent);
        await delay(200, undefined, { signal: client.signal });
      }
    }
    const query = new URLSearchParams({
      seatId: student.seatId,
      sessionId: list.sessionId,
    });
    let heartbeats = 0;
    while (performance.now() < deadline && !client.signal.aborted) {
      const state = await student.editor.rpc(student, "heartbeat", consent);
      const jobs =
        state.agentToolBatch ?? (state.agentTool ? [state.agentTool] : []);
      for (const job of jobs) {
        // 대형 파일 본문을 실제 agent:result HTTP 요청으로 전송한다.
        await client.student(
          student,
          "agent:result",
          { toolId: job.id, result: workspace.result(job) },
          true,
        );
      }
      if (heartbeats++ % 10 === 0) {
        await student.chrome.rpc(student, "chrome/state");
        const history = await client.get(
          "diagnosis-history?" + query,
          "진단 이력 목록",
        );
        if (
          history.some(
            ({ id, capturePending }) =>
              id === analysis.analysisId && !capturePending,
          )
        ) {
          const detail = await client.get(
            "diagnosis-history?" + query + "&analysisId=" + analysis.analysisId,
            "진단 이력 상세",
          );
          const saved = detail.snapshot;
          const sources = saved?.sources ?? [];
          if (
            saved?.projectTruncated ||
            saved?.diagnosisMissingFiles?.length ||
            saved?.diagnosisCaptureErrors?.length ||
            saved?.projectFiles?.length !== workspace.files.length ||
            sources.length !== workspace.files.length
          )
            throw Error("진단 이력 파일 누락 또는 수집 중단");
          const remaining = new Set(workspace.files);
          for (const source of sources) {
            if (
              !remaining.delete(source.file) ||
              source.content !== workspace.contentFor(source.file)
            )
              throw Error("진단 이력 파일 내용 불일치");
          }
          student.diagnosisVerified = (student.diagnosisVerified ?? 0) + 1;
          return;
        }
      }
      await delay(jobs.length ? 5 : 100, undefined, { signal: client.signal });
    }
    throw Error("진단 수집 완료 시간 초과");
  });
}

async function help(client, student) {
  const { request } = await student.chrome.rpc(student, "help-request");
  const started = await client.dashboard("help-requests/start", {
    id: request.id,
    expectedRevision: request.revision,
  });
  await client.dashboard("help-requests/complete", {
    id: request.id,
    expectedRevision: started.request?.revision ?? request.revision + 1,
  });
  student.helpVerified = true;
}
async function question(client, student) {
  const result = await student.chrome.rpc(student, "questions/send", {
    text: "부하 테스트 실습 질문",
    kind: "question",
  });
  await client.dashboard("questions/answer", {
    id: result.question.id,
    text: "모의 답변",
  });
  const { questions } = await student.chrome.rpc(student, "questions/list");
  if (
    !questions.some(
      ({ id, answeredAt }) => id === result.question.id && answeredAt,
    )
  )
    throw Error("질의응답 반영 확인 실패");
  student.questionVerified = true;
}

export async function runStudent(
  client,
  student,
  workspace,
  options,
  deadline,
  designatedDiagnosis,
) {
  try {
    await setupStudent(client, student);
    student.ready = true;
  } catch (error) {
    client.metrics.record("검증/수강생 초기화", 0, false, error.message);
    return;
  }
  let cycle = 0;
  let nextDiagnosis = designatedDiagnosis ? 0 : Infinity;
  while (
    (cycle === 0 || performance.now() < deadline) &&
    !client.signal.aborted
  ) {
    const start = performance.now();
    try {
      await student.chrome.rpc(student, "chrome/state");
      await student.editor.rpc(student, "heartbeat", consent);
      const isError = performance.now() >= nextDiagnosis;
      const snapshotId = await workSync(client, student, workspace, isError);
      if (isError) {
        student.diagnosisAttempted = (student.diagnosisAttempted ?? 0) + 1;
        nextDiagnosis = Infinity;
        try {
          await diagnose(client, student, workspace, snapshotId, options);
        } finally {
          if (options.diagnosisEvery)
            nextDiagnosis = performance.now() + options.diagnosisEvery * 1000;
        }
        // 조교 호출의 자동 진단과 중복되지 않도록 일반 실습 상태로 복귀한다.
        await workSync(client, student, workspace, false);
      }
      if (cycle % 2 === 0) {
        if (student.online) await question(client, student);
        else await help(client, student);
      } else if (cycle % 3 === 0) await question(client, student);
    } catch (error) {
      client.metrics.record(
        "검증/수강생 작업 주기",
        performance.now() - start,
        false,
        error.message,
      );
    }
    cycle++;
    const phase =
      (performance.now() - options.loadStart) / (options.duration * 1000);
    const interval =
      options.profile === "spike" && (phase < 1 / 3 || phase >= 2 / 3)
        ? Math.min(10000, options.interval * 5)
        : options.interval;
    const wait = Math.min(
      deadline - performance.now(),
      Math.max(0, interval - (performance.now() - start)),
    );
    if (wait > 0)
      await delay(wait, undefined, { signal: client.signal }).catch(() => {});
  }
  if (!client.signal.aborted) {
    try {
      await survey(client, student, true);
      student.complete = true;
      await student.editor.rpc(student, "heartbeat", consent);
      const finalState = await student.chrome.rpc(student, "chrome/state");
      student.connectionConfirmed = finalState.editorConnected === true;
    } catch (error) {
      client.metrics.record("검증/수강생 종료 설문", 0, false, error.message);
    }
  }
}
