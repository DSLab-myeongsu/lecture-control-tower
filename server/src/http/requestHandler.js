import {
  captureDiagnosisSnapshot,
  discardDiagnosisSnapshot,
  discardPendingDiagnosis,
  clearPendingDiagnosisSnapshots,
  incompleteDiagnosisSnapshot,
  loadDiagnosisEntry,
  saveDiagnosis,
} from "../services/diagnosisHistory.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { validTokenLimit } from "../repositories/analysisSettings.js";
import { createHash } from "node:crypto";
import { readJson, sendJson, RequestBodyError } from "./json.js";
import {
  isLiveWorkspaceSnapshot,
  liveWorkspaceSnapshotId,
} from "../services/editorSession.js";
import {
  createAnalysisJobs,
  validAnalysisJobId,
} from "../services/analysisJobs.js";

function hasSnapshotConsent(student, snapshotId) {
  return (
    student?.aiAllowed === true &&
    student.workSnapshots?.some(
      (item) => item.id === snapshotId && item.aiAllowedAtCapture === true,
    )
  );
}

function awaitingErrorEvidence(student) {
  const telemetry = student?.telemetry;
  const latest = student?.workSnapshots?.[0];
  if (
    !telemetry ||
    !(telemetry.diagnostics.counts.errors > 0 || telemetry.runtimeError)
  )
    return false;
  if (
    Object.hasOwn(telemetry, "analysisTargetId") &&
    (!telemetry.analysisTargetId ||
      !telemetry.errorEvidenceAt ||
      latest?.analysisTargetId !== telemetry.analysisTargetId)
  )
    return true;
  return Boolean(
    telemetry.errorEvidenceAt &&
    (!latest?.hasError || latest.capturedAt < telemetry.errorEvidenceAt),
  );
}

// 과거 스냅샷은 열람 가능하지만 신규 분석은 현재 오류만 대상으로 한다.
export function diagnosableSnapshotId(student) {
  const latest = student?.workSnapshots?.[0];
  if (!latest || !latest.hasError || !hasSnapshotConsent(student, latest.id))
    return null;
  const telemetry = student.telemetry;
  if (
    !telemetry ||
    !(telemetry.diagnostics.counts.errors > 0 || telemetry.runtimeError)
  )
    return null;

  if (awaitingErrorEvidence(student)) return null;
  return latest.id;
}

export function createRequestHandler({
  students,
  agentTools,
  telemetryStore,
  activityLogs,
  helpRequests,
  errorAnalyzer,
  analysisSettings,
  lectureSettings,
  log,
  notify = () => {},
  maxConcurrentAnalyses = 2,
}) {
  const analysisLimit =
    Number.isInteger(maxConcurrentAnalyses) && maxConcurrentAnalyses >= 1
      ? maxConcurrentAnalyses
      : 2;
  let activeAnalyses = 0;
  let closing = false;
  const activeAnalysisCancellations = new Set();
  // 스냅샷 동기화와 전체 파일 조회의 동시 조회 슬롯을 분리하여 경합(HTTP 429)을 방지한다.
  function createReadLimiter(globalLimit = 4, seatLimit = 2) {
    let active = 0;
    const bySeat = new Map();
    return {
      acquire(seatId) {
        const seatReads = bySeat.get(seatId) ?? 0;
        if (active >= globalLimit || seatReads >= seatLimit) return false;
        active++;
        bySeat.set(seatId, seatReads + 1);
        return true;
      },
      release(seatId) {
        active--;
        const remaining = (bySeat.get(seatId) ?? 1) - 1;
        if (remaining) bySeat.set(seatId, remaining);
        else bySeat.delete(seatId);
      },
    };
  }
  const detailReadLimiter = createReadLimiter(4, 2);
  const liveSourceReadLimiter = createReadLimiter(4, 2);
  // 불변 스냅샷별 허용 파일 경로를 캐시해 전체 파일·청크 조회 시 반복 디스크 파싱을 줄인다.
  const MAX_ALLOWED_FILE_CACHE = 64;
  const MAX_AI_RESULTS_PER_STUDENT = 32;
  const allowedFilesCache = new Map();
  const workListEtagCache = new WeakMap();
  function setAiResult(student, snapshotId, analysis) {
    student.aiResults ??= new Map();
    student.aiResults.delete(snapshotId);
    student.aiResults.set(snapshotId, analysis);
    while (student.aiResults.size > MAX_AI_RESULTS_PER_STUDENT) {
      student.aiResults.delete(student.aiResults.keys().next().value);
    }
  }
  async function getAllowedFilesForSnapshot(student, snapshotId) {
    const key = `${student.seatId}:${student.telemetrySessionId}:${snapshotId}`;
    const cached = allowedFilesCache.get(key);
    if (cached) {
      allowedFilesCache.delete(key);
      allowedFilesCache.set(key, cached);
      return cached;
    }
    const snapshot = JSON.parse(
      (await telemetryStore.loadDashboardWork(student, snapshotId)).toString(
        "utf8",
      ),
    );
    const allowed = new Set();
    for (const file of snapshot.projectFiles ?? []) allowed.add(file);
    for (const source of snapshot.sources ?? [])
      if (source?.file) allowed.add(source.file);
    for (const notebook of snapshot.notebooks ?? [])
      if (notebook?.file) allowed.add(notebook.file);
    if (snapshot.triggerFile) allowed.add(snapshot.triggerFile);
    if (snapshot.activeFile) allowed.add(snapshot.activeFile);
    for (const file of snapshot.openEditorFiles ?? []) allowed.add(file);
    for (const item of snapshot.changedFiles ?? [])
      if (item?.file) allowed.add(item.file);
    for (const item of snapshot.diagnostics ?? [])
      if (item?.file) allowed.add(item.file);
    if (allowedFilesCache.size >= MAX_ALLOWED_FILE_CACHE) {
      const oldestKey = allowedFilesCache.keys().next().value;
      allowedFilesCache.delete(oldestKey);
    }
    allowedFilesCache.set(key, allowed);
    return allowed;
  }
  const analysisJobs = createAnalysisJobs();
  const prunePendingDiagnosisSnapshots = (student) => {
    const pending = student?.pendingDiagnosisSnapshots;
    if (!pending) return;
    const now = Date.now();
    for (const [token, entry] of pending) {
      if (entry?.expiresAt && now >= entry.expiresAt)
        discardPendingDiagnosis(student, token);
    }
  };
  const handler = async (
    request,
    response,
    { showCallArchive = false } = {},
  ) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const path = url.pathname;
      if (
        request.method === "GET" &&
        path === "/api/dashboard/work-snapshots"
      ) {
        const view = url.searchParams.get("view");
        if (
          !["list", "detail", "sync", "sync-detail"].includes(view) ||
          url.searchParams.has("delta") ||
          url.searchParams.has("knownIds") ||
          url.searchParams.has("limit")
        )
          return sendJson(response, 400, {
            error: "view=list 또는 view=detail을 사용하세요.",
          });
        const student = students.get(url.searchParams.get("seatId"));
        const workSnapshots = (student?.workSnapshots ?? []).map(
          ({ id, capturedAt, trigger }) => ({ id, capturedAt, trigger }),
        );

        const syncEvents = student?.workSyncEvents ?? [];
        const syncOffset = student?.workSyncOffset ?? 0;
        if (view === "sync") {
          const after = Number(url.searchParams.get("after"));
          if (
            !student ||
            url.searchParams.get("sessionId") !== student.telemetrySessionId ||
            !url.searchParams.has("after") ||
            !Number.isSafeInteger(after) ||
            after < syncOffset ||
            after > syncOffset + syncEvents.length
          )
            return sendJson(response, 409, {
              error: "Session or cursor changed",
            });
          const localStart = after - syncOffset;
          const events = syncEvents.slice(localStart, localStart + 32);
          return sendJson(response, 200, {
            items: events.map((item) => ({
              id: item.id,
              capturedAt: item.capturedAt,
              trigger: item.trigger,
              ...(student.floating
                ? { live: isLiveWorkspaceSnapshot(student, item) }
                : {}),
            })),
            nextCursor: after + events.length,
          });
        }

        if (view === "detail" || view === "sync-detail") {
          const snapshotId = url.searchParams.get("snapshotId");
          if (
            !student ||
            url.searchParams.get("sessionId") !== student.telemetrySessionId ||
            !(view === "sync-detail"
              ? student.workSyncById?.has(snapshotId) ||
                workSnapshots.some((item) => item.id === snapshotId)
              : workSnapshots.some((item) => item.id === snapshotId))
          )
            return sendJson(response, 404, { error: "Snapshot not found" });
          if (!detailReadLimiter.acquire(student.seatId)) {
            response.setHeader("Retry-After", "2");
            return sendJson(response, 429, {
              error: "Snapshot read capacity busy",
            });
          }
          try {
            const bytes = await telemetryStore.loadDashboardWork(
              student,
              snapshotId,
            );
            if (students.get(student.seatId) !== student)
              return sendJson(response, 409, { error: "Session changed" });
            if (response.destroyed) return;

            response.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store",
              "Content-Length": bytes.byteLength,
            });
            await new Promise((resolve) => {
              response.once("close", resolve);
              response.end(bytes, resolve);
            });
            return;
          } finally {
            detailReadLimiter.release(student.seatId);
          }
        }
        const aiAccess = {
          errorEvidencePending: awaitingErrorEvidence(student),
          aiConfigured: errorAnalyzer.configured,
          aiDiagnosableSnapshotId: diagnosableSnapshotId(student),
          aiAllowed: student?.aiAllowed === true,
          aiResultSnapshotIds: [...(student?.aiResults?.keys() ?? [])],
          aiResultVersions: Object.fromEntries(
            [...(student?.aiResults ?? [])].map(([id, result]) => [
              id,
              result.analysisId ?? result.analyzedAt ?? "",
            ]),
          ),
        };
        const liveWorkspace = student?.floating
          ? {
              revision: student.liveWorkspaceRevision ?? 0,
              snapshotId: liveWorkspaceSnapshotId(student),
            }
          : undefined;
        // 동기화 버퍼 회전 이후에도 모든 순번은 절대 커서로 전달한다.
        const syncCursor = syncOffset + syncEvents.length;
        let syncStartCursor = syncOffset;
        for (let index = syncEvents.length - 1; index >= 0; index--) {
          const event = syncEvents[index];
          if (
            event?.hasCompleteProject === true &&
            (!student?.floating || isLiveWorkspaceSnapshot(student, event))
          ) {
            syncStartCursor = syncOffset + index;
            break;
          }
        }
        // 스냅샷은 ID 단위로 불변이며 AI 상태도 버전에 포함한다.
        const etagSource = JSON.stringify({
          sessionId: student?.telemetrySessionId ?? null,
          snapshotIds: workSnapshots.map((item) => item.id),
          syncCursor,
          syncOffset,
          liveWorkspace,
          ...aiAccess,
        });
        const cachedEtag = student ? workListEtagCache.get(student) : null;
        let etag;
        if (cachedEtag?.source === etagSource) {
          etag = cachedEtag.etag;
        } else {
          etag =
            '"' + createHash("sha256").update(etagSource).digest("hex") + '"';
          if (student)
            workListEtagCache.set(student, { source: etagSource, etag });
        }
        response.setHeader("ETag", etag);
        if (request.headers["if-none-match"] === etag) {
          response.writeHead(304, { "Cache-Control": "no-store" });
          return response.end();
        }
        return sendJson(response, 200, {
          sessionId: student?.telemetrySessionId ?? null,
          items: workSnapshots,
          syncCursor,
          syncOffset,
          syncStartCursor,
          liveWorkspace,
          ...aiAccess,
        });
      }
      if (request.method === "GET" && path === "/api/dashboard/live-source") {
        const seatId = url.searchParams.get("seatId");
        const sessionId = url.searchParams.get("sessionId");
        const snapshotId = url.searchParams.get("snapshotId");
        const file = url.searchParams.get("file");
        const startLine = Number(url.searchParams.get("startLine") || 1);
        const full = url.searchParams.has("offset");
        const offset = Number(url.searchParams.get("offset"));
        const version = url.searchParams.get("version");
        const student = students.get(seatId);
        const rootFor = (roots) =>
          roots
            ?.filter(
              ({ prefix }) =>
                !prefix || file === prefix || file?.startsWith(prefix + "/"),
            )
            .sort(
              (first, second) => second.prefix.length - first.prefix.length,
            )[0];
        const previousRoots =
          student?.workSyncById?.get(snapshotId)?.workspaceRoots;
        const expectedRoot = rootFor(previousRoots);
        const sameWorkspacePath = () => {
          const currentRoots = student?.workSnapshots?.[0]?.workspaceRoots;
          if (!previousRoots || !currentRoots || !file) return true;
          const current = rootFor(currentRoots);
          return Boolean(
            expectedRoot &&
            current &&
            expectedRoot.id === current.id &&
            expectedRoot.prefix === current.prefix,
          );
        };
        const canSend = () =>
          Boolean(student) &&
          students.get(seatId) === student &&
          student.telemetrySessionId === sessionId &&
          student.workSharingAllowed === true &&
          sameWorkspacePath() &&
          (full
            ? student.workSyncById?.has(snapshotId) ||
              student.workSnapshots?.some((item) => item.id === snapshotId)
            : student.workSnapshots?.[0]?.id === snapshotId);
        if (!canSend())
          return sendJson(response, 409, {
            error: "현재 작업 공유 상태가 변경되었습니다.",
          });
        if (
          !file ||
          file.length > 512 ||
          !Number.isSafeInteger(startLine) ||
          startLine < 1 ||
          (full &&
            (!Number.isSafeInteger(offset) ||
              offset < 0 ||
              (offset > 0 && !/^[a-f0-9]{64}$/.test(version ?? ""))))
        )
          return sendJson(response, 400, { error: "Invalid source request" });
        if (!liveSourceReadLimiter.acquire(seatId)) {
          response.setHeader("Retry-After", "2");
          return sendJson(response, 429, {
            error: "Snapshot read capacity busy",
          });
        }
        const controller = new AbortController();
        const abort = () => controller.abort();
        response.once("close", abort);
        try {
          const allowedFiles = await getAllowedFilesForSnapshot(
            student,
            snapshotId,
          );
          if (!allowedFiles.has(file) || !canSend())
            return sendJson(response, 404, { error: "File not available" });
          const result = await agentTools.invoke(
            student,
            "read_source_file",
            full
              ? {
                  file,
                  dashboardOffset: offset,
                  ...(expectedRoot
                    ? { dashboardWorkspaceRoot: expectedRoot.id }
                    : {}),
                  ...(offset > 0 ? { dashboardVersion: version } : {}),
                }
              : { file, startLine, lineCount: 100 },
            canSend,
            { purpose: "dashboard", signal: controller.signal },
          );
          if (response.destroyed) return;
          if (!canSend())
            return sendJson(response, 409, {
              error: "파일을 조회할 수 없습니다.",
            });
          if (!result?.ok) {
            if (
              result?.permanent === true &&
              result.code === "UNSUPPORTED_FILE"
            )
              return sendJson(response, 422, {
                error: "읽을 수 없는 파일입니다.",
                code: result.code,
              });
            return sendJson(response, 409, {
              error: "파일을 조회할 수 없습니다.",
            });
          }
          return sendJson(response, 200, result.data);
        } catch {
          if (!response.destroyed)
            return sendJson(response, 503, {
              error: "파일을 조회할 수 없습니다.",
            });
        } finally {
          response.removeListener("close", abort);
          controller.abort();
          liveSourceReadLimiter.release(seatId);
        }
      }
      if (request.method === "GET" && path === "/api/health") {
        response.setHeader("X-LCT-Transport", "http");
        response.setHeader("X-LCT-Realtime", "websocket");
        return sendJson(response, 200, {
          ok: true,
          service: "lecture-control-tower",
          runId: activityLogs.run.id,
        });
      }
      if (request.method === "GET" && path === "/api/dashboard/logs/runs") {
        return sendJson(response, 200, {
          currentRun: activityLogs.run,
          runs: activityLogs.listRuns(),
        });
      }
      if (request.method === "GET" && path === "/api/dashboard/logs") {
        return sendJson(
          response,
          200,
          url.searchParams.size
            ? activityLogs.query(url.searchParams)
            : activityLogs.snapshot(),
        );
      }
      if (request.method === "GET" && path === "/api/dashboard/logs/export") {
        const chunks = activityLogs.exportJsonlChunks(url.searchParams);
        response.writeHead(200, {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Content-Disposition": `attachment; filename=lecture-activity-logs-${activityLogs.selectedRun(url.searchParams).id}.jsonl`,
          "Cache-Control": "no-store",
        });
        // 느린 클라이언트의 역압과 연결 종료를 스트림에 위임한다.
        await pipeline(Readable.from(chunks), response);
        return;
      }
      if (
        request.method === "GET" &&
        path === "/api/dashboard/help-requests/runs"
      ) {
        return sendJson(response, 200, {
          currentRun: activityLogs.run,
          runs: showCallArchive ? helpRequests.listRuns() : [activityLogs.run],
        });
      }
      // 지원 요청 목록은 현재 실행 또는 로컬 아카이브 설정을 따른다.
      if (request.method === "GET" && path === "/api/dashboard/help-requests") {
        const requestedRunId = url.searchParams.get("runId");
        if (
          requestedRunId &&
          requestedRunId !== activityLogs.run.id &&
          !showCallArchive
        )
          return sendJson(response, 404, {
            error: "현재 서버 실행만 조회할 수 있습니다.",
          });
        const runId = requestedRunId ?? activityLogs.run.id;
        const items = helpRequests.snapshot(runId);
        return items === null
          ? sendJson(response, 404, {
              error: "서버 실행 이력을 찾을 수 없습니다.",
            })
          : sendJson(response, 200, { runId, items });
      }
      if (
        request.method === "GET" &&
        path === "/api/dashboard/diagnosis-history"
      ) {
        const student = students.get(url.searchParams.get("seatId"));
        if (
          !student ||
          student.telemetrySessionId !== url.searchParams.get("sessionId") ||
          student.aiAllowed !== true ||
          student.workSharingAllowed !== true
        )
          return sendJson(response, 403, { error: "공유 동의가 필요합니다." });
        const id = url.searchParams.get("analysisId");
        const history = student.diagnosisHistory ?? new Map();
        if (id) {
          const sessionId = student.telemetrySessionId;
          const entry = await loadDiagnosisEntry(student, id, telemetryStore);
          if (
            students.get(student.seatId) !== student ||
            student.telemetrySessionId !== sessionId ||
            student.aiAllowed !== true ||
            student.workSharingAllowed !== true
          )
            return sendJson(response, 403, {
              error: "공유 동의가 필요합니다.",
            });
          return sendJson(
            response,
            entry ? 200 : 404,
            entry ?? { error: "진단 이력이 없습니다." },
          );
        }
        return sendJson(
          response,
          200,
          [...history].reverse().map(([id, entry]) => ({
            id,
            analyzedAt: entry.analysis.analyzedAt,
            errorType: entry.analysis.errorType,
            capturePending: entry.capturePending === true,
          })),
        );
      }
      if (
        request.method === "GET" &&
        path === "/api/dashboard/error-analysis"
      ) {
        const seatId = url.searchParams.get("seatId");
        const snapshotId = url.searchParams.get("snapshotId");
        const student = students.get(seatId);
        if (!student?.workSnapshots?.some((item) => item.id === snapshotId))
          return sendJson(response, 404, {
            error: "현재 연결에서 해당 작업 상태를 찾을 수 없습니다.",
          });
        if (!hasSnapshotConsent(student, snapshotId))
          return sendJson(response, 403, {
            error: "수강생의 외부 AI 분석 공유 동의가 필요합니다.",
          });
        const result = student.aiResults?.get(snapshotId);
        return result
          ? sendJson(response, 200, result)
          : sendJson(response, 404, {
              error: "저장된 AI 진단 결과가 없습니다.",
            });
      }
      if (path === "/api/dashboard/lecture-settings") {
        if (request.method === "GET")
          return sendJson(response, 200, lectureSettings.get());
        return sendJson(response, 405, { error: "Method not allowed" });
      }
      if (path === "/api/dashboard/analysis-settings") {
        if (request.method === "GET")
          return sendJson(response, 200, analysisSettings.get());
        if (request.method === "POST") {
          const { maxInputTokens, maxTotalInputTokens } = await readJson(
            request,
            4096,
          );
          if (
            !validTokenLimit(maxInputTokens) ||
            (maxTotalInputTokens !== undefined &&
              !validTokenLimit(maxTotalInputTokens))
          )
            return sendJson(response, 400, {
              error: "최대 입력 토큰 수는 양의 정수여야 합니다.",
            });
          const effectiveTotal =
            maxTotalInputTokens ?? analysisSettings.get().maxTotalInputTokens;
          if (maxInputTokens > effectiveTotal)
            return sendJson(response, 400, {
              error:
                "요청별 최대 입력 토큰 수는 누적 최대 입력 토큰 수 이하이어야 합니다.",
            });
          return sendJson(
            response,
            200,
            analysisSettings.set(maxInputTokens, maxTotalInputTokens),
          );
        }
        return sendJson(response, 405, { error: "Method not allowed" });
      }
      if (path === "/api/dashboard/error-analysis/job") {
        if (request.method === "GET") {
          const job = analysisJobs.get(url.searchParams.get("jobId"));
          if (!job)
            return sendJson(response, 404, {
              error: "분석 작업을 찾을 수 없습니다.",
            });
          if (!job.hasConsent()) {
            analysisJobs.cancel(url.searchParams.get("jobId"));
            return sendJson(response, 403, {
              error: "수강생의 외부 AI 분석 공유 동의가 필요합니다.",
            });
          }
          if (!job.result) return sendJson(response, 202, { state: "running" });
          response.setHeader("X-LCT-Analysis-State", "completed");
          return sendJson(response, job.result.status, job.result.body);
        }
        if (request.method === "POST") {
          const { jobId } = await readJson(request, 4096);
          if (!validAnalysisJobId(jobId))
            return sendJson(response, 400, { error: "Invalid job ID" });
          analysisJobs.cancel(jobId);
          return sendJson(response, 200, { cancelled: true });
        }
        return sendJson(response, 405, { error: "Method not allowed" });
      }
      if (request.method !== "POST")
        return sendJson(response, 404, { error: "Not found" });
      if (path === "/api/dashboard/error-analysis/cancel") {
        const { seatId, snapshotId, confirmationToken } = await readJson(
          request,
          4096,
        );
        const student = students.get(seatId);
        if (student) {
          discardPendingDiagnosis(student, confirmationToken);
          prunePendingDiagnosisSnapshots(student);
          errorAnalyzer.cancelApproval?.(confirmationToken, {
            seatId,
            snapshotId,
            runId: activityLogs.run.id,
            sessionId: student.telemetrySessionId,
          });
        }
        return sendJson(response, 200, { cancelled: true });
      }
      if (path === "/api/dashboard/error-analysis") {
        const { seatId, snapshotId, confirmationToken, refresh, jobId } =
          await readJson(request, 16384);
        if (jobId !== undefined && !validAnalysisJobId(jobId))
          return sendJson(response, 400, { error: "Invalid job ID" });
        if (jobId !== undefined) {
          const existing = analysisJobs.get(jobId);
          if (existing) {
            if (
              existing.seatId !== seatId ||
              existing.snapshotId !== snapshotId ||
              !existing.hasConsent()
            )
              return sendJson(response, 409, {
                error: "분석 작업 정보가 변경되었습니다.",
              });
            return sendJson(response, 202, { jobId });
          }
        }
        const student = students.get(seatId);
        const snapshotMetadata = student?.workSnapshots?.find(
          (item) => item.id === snapshotId,
        );
        if (!student || !snapshotMetadata)
          return sendJson(response, 404, {
            error: "현재 연결에서 해당 작업 상태를 찾을 수 없습니다.",
          });
        if (!hasSnapshotConsent(student, snapshotId))
          return sendJson(response, 403, {
            error: "수강생의 외부 AI 분석 공유 동의가 필요합니다.",
          });
        if (diagnosableSnapshotId(student) !== snapshotId)
          return sendJson(response, 409, {
            code: "NO_CURRENT_ERROR",
            error: "현재 실습 상태를 다시 확인해 주세요.",
          });
        if (!errorAnalyzer.configured)
          return sendJson(response, 503, {
            error: "서버에 OpenRouter API 키와 모델을 설정하세요.",
          });
        student.aiResults ??= new Map();
        if (
          confirmationToken == null &&
          refresh !== true &&
          student.aiResults.has(snapshotId)
        )
          return sendJson(response, 200, student.aiResults.get(snapshotId));
        student.aiInFlight ??= new Set();
        if (student.aiInFlight.size > 0 || activeAnalyses >= analysisLimit)
          return sendJson(response, 429, {
            error: "AI 분석이 진행 중입니다. 잠시 후 다시 시도하세요.",
          });
        const sessionId = student.telemetrySessionId;
        const workspaceRevision = student.liveWorkspaceRevision;
        // 진단 요청 시점에 서버가 확보한 현재 작업 상태를 기준으로 고정한다.
        const errorEvidenceAt = student.telemetry?.errorEvidenceAt;
        const eventMetadata = snapshotMetadata;
        const hasConsent = () =>
          !closing &&
          students.get(seatId) === student &&
          student.telemetrySessionId === sessionId &&
          hasSnapshotConsent(student, snapshotId) &&
          eventMetadata.aiAllowedAtCapture === true;
        const isScopeValid = hasConsent;
        const historyConsent = () =>
          !closing &&
          students.get(seatId) === student &&
          student.telemetrySessionId === sessionId &&
          student.aiAllowed === true &&
          student.workSharingAllowed === true &&
          eventMetadata.aiAllowedAtCapture === true;
        const job =
          jobId === undefined
            ? null
            : analysisJobs.start(jobId, {
                seatId,
                snapshotId,
                hasConsent,
                cancelApproval: (token) => {
                  discardPendingDiagnosis(student, token);
                  prunePendingDiagnosisSnapshots(student);
                  errorAnalyzer.cancelApproval?.(token, {
                    seatId,
                    snapshotId,
                    runId: activityLogs.run.id,
                    sessionId,
                  });
                },
              });
        if (jobId !== undefined && !job)
          return sendJson(response, 429, {
            error: "분석 작업이 많습니다. 잠시 후 다시 시도하세요.",
          });
        student.aiInFlight.add(snapshotId);
        activeAnalyses++;
        const analysisController = job?.controller ?? new AbortController();
        let captureController = new AbortController();
        let analysisCompleted = false;
        let captureRetained = false;
        let capturePromise = Promise.resolve({ snapshot: undefined });
        const cancelAnalysis = () => {
          analysisController.abort();
          if (!analysisCompleted && !captureRetained) captureController.abort();
        };
        activeAnalysisCancellations.add(cancelAnalysis);
        const onAnalysisAbort = () => {
          if (!analysisCompleted && !captureRetained) captureController.abort();
        };
        analysisController.signal.addEventListener("abort", onAnalysisAbort, {
          once: true,
        });
        const reply = (status, body) =>
          job ? job.finish(status, body) : sendJson(response, status, body);
        const disconnected = () => !job && response.destroyed;
        const onResponseClose = () => {
          if (!response.writableEnded) cancelAnalysis();
        };
        if (!job) response.once("close", onResponseClose);
        const scopeMonitor = setInterval(() => {
          analysisJobs.prune();
          if (!isScopeValid()) cancelAnalysis();
        }, 1000);
        scopeMonitor.unref();
        const runAnalysis = async () => {
          try {
            const canSend = () =>
              !analysisController.signal.aborted && isScopeValid();
            const canCapture = () =>
              !captureController.signal.aborted &&
              historyConsent() &&
              student.liveWorkspaceRevision === workspaceRevision;
            const scopeChanged = () =>
              reply(
                409,
                hasConsent()
                  ? {
                      code: "ANALYSIS_SCOPE_CHANGED",
                      error: "현재 실습 상태를 다시 확인해 주세요.",
                    }
                  : { error: "수강생 연결 또는 공유 상태가 변경되었습니다." },
              );
            // 진단 시작 시 선택된 불변 스냅샷을 읽는다.

            let eventSnapshot;

            student.pendingDiagnosisSnapshots ??= new Map();
            prunePendingDiagnosisSnapshots(student);
            if (confirmationToken == null) {
              const bytes = await telemetryStore.loadDashboardWork(
                student,
                eventMetadata.id,
              );
              if (!canSend()) return scopeChanged();
              eventSnapshot = JSON.parse(bytes.toString("utf8"));
              // 전체 워크스페이스 수집은 분석 시작을 막지 않도록 병렬 실행한다.
              capturePromise = captureDiagnosisSnapshot(
                eventSnapshot,
                student,
                agentTools,
                canCapture,
                captureController.signal,
                { telemetryStore, log },
              ).then(
                (snapshot) => ({ snapshot }),
                (error) => ({ error }),
              );
            } else {
              const pendingEntry =
                student.pendingDiagnosisSnapshots.get(confirmationToken);
              if (pendingEntry) {
                eventSnapshot = pendingEntry.eventSnapshot;
                captureController =
                  pendingEntry.controller ?? captureController;
                capturePromise =
                  pendingEntry.capturePromise ??
                  Promise.resolve({ snapshot: pendingEntry.snapshot });
                student.pendingDiagnosisSnapshots.delete(confirmationToken);
              }
            }
            const result = await errorAnalyzer.analyze(snapshotMetadata, {
              seatId,
              runId: activityLogs.run.id,
              sessionId,
              eventSnapshot,
              expectedEventAt: errorEvidenceAt,
              getMaxInputTokens: () => analysisSettings.get().maxInputTokens,
              getMaxTotalInputTokens: () =>
                analysisSettings.get().maxTotalInputTokens,
              confirmationToken,
              canSend,
              isScopeValid,
              signal: analysisController.signal,
              invokeTool: async (name, args, options) => {
                if (!canSend() || options.signal?.aborted)
                  throw Error("Analysis cancelled");
                return agentTools.invoke(student, name, args, canSend, options);
              },
            });
            if (!canSend()) {
              if (result.budgetWarning)
                errorAnalyzer.cancelApproval?.(
                  result.budgetWarning.confirmationToken,
                  {
                    seatId,
                    snapshotId,
                    runId: activityLogs.run.id,
                    sessionId,
                  },
                );
              if (closing || disconnected()) return;
              return scopeChanged();
            }
            if (result.budgetWarning) {
              const { inputTokens, maxInputTokens } = result.budgetWarning;
              log("info", "ai_analysis_confirmation_required", {
                seatId,
                snapshotId,
                inputTokens,
                maxInputTokens,
              });
              // 긴 전체 수집 때문에 토큰 승인 응답이 만료되지 않도록 수집 작업을 보존한다.
              if (!canSend()) return scopeChanged();
              captureRetained = true;
              student.pendingDiagnosisSnapshots.set(
                result.budgetWarning.confirmationToken,
                {
                  capturePromise,
                  controller: captureController,
                  eventSnapshot,
                  expiresAt: result.budgetWarning.expiresAt,
                },
              );
              return reply(409, result.budgetWarning);
            }
            if (result.verificationFailureReason === "model_preflight_failed")
              return reply(503, {
                error:
                  "분석 또는 검증 모델의 사용 가능 여부와 ZDR 경로를 확인할 수 없습니다.",
                code: "MODEL_PREFLIGHT_FAILED",
              });
            const analysis = {
              ...result,
              snapshotId,
              capturedAt: snapshotMetadata.capturedAt,
              analyzedAt: new Date().toISOString(),
            };
            analysisCompleted = true;
            setAiResult(student, snapshotId, analysis);
            const capturePending = Boolean(eventSnapshot);
            saveDiagnosis(
              student,
              analysis,
              null,
              telemetryStore,
              capturePending,
            );
            activityLogs.recordAnalysis(student, analysis);
            notify("activity-logs-changed", {});
            notify("work:changed", { seatId });
            notify("diagnosis-history-changed", { seatId });
            if (capturePending) {
              captureRetained = true;
              // 분석 결과는 즉시 반환하되 이력은 수집 완료 후에만 확정한다.
              const historyScopeCheck = setInterval(() => {
                if (!historyConsent()) captureController.abort();
              }, 1000);
              historyScopeCheck.unref();
              void capturePromise
                .then((capturedForHistory) => {
                  if (!historyConsent() || captureController.signal.aborted) {
                    discardDiagnosisSnapshot(capturedForHistory.snapshot);
                    return;
                  }
                  if (capturedForHistory.error) {
                    log("warn", "ai_diagnosis_snapshot_capture_failed", {
                      seatId,
                      snapshotId,
                      stage: "completed",
                      code: capturedForHistory.error.code ?? "unknown",
                    });
                  }
                  saveDiagnosis(
                    student,
                    analysis,
                    capturedForHistory.snapshot ??
                      incompleteDiagnosisSnapshot(eventSnapshot),
                    telemetryStore,
                    false,
                    log,
                  );
                  notify("diagnosis-history-changed", { seatId });
                })
                .catch((error) =>
                  log("warn", "ai_diagnosis_snapshot_capture_failed", {
                    seatId,
                    snapshotId,
                    stage: "save",
                    code: error.code ?? "unknown",
                  }),
                )
                .finally(() => {
                  clearInterval(historyScopeCheck);
                  captureController.abort();
                });
            }
            log("info", "ai_analysis_completed", {
              seatId,
              snapshotId,
              analysisId: result.analysisId,
            });
            return reply(200, analysis);
          } catch (error) {
            if (closing || disconnected()) return;
            if (!hasConsent())
              return reply(409, {
                error: "수강생 연결 또는 공유 상태가 변경되었습니다.",
              });
            if (!isScopeValid())
              return reply(409, {
                code: "ANALYSIS_SCOPE_CHANGED",
                error: "현재 실습 상태를 다시 확인해 주세요.",
              });
            log("warn", "ai_analysis_failed", {
              seatId,
              snapshotId,
              code: error.code ?? "unknown",
            });
            return reply(error.code === "approval_expired" ? 409 : 502, {
              error:
                error.publicMessage ??
                "AI 분석에 실패했습니다. 서버 설정을 확인하고 다시 시도하세요.",
            });
          } finally {
            if (!job) response.off("close", onResponseClose);
            clearInterval(scopeMonitor);
            analysisController.signal.removeEventListener(
              "abort",
              onAnalysisAbort,
            );
            cancelAnalysis();
            if (!captureRetained) {
              captureController.abort();
              void capturePromise
                .then(({ snapshot }) => discardDiagnosisSnapshot(snapshot))
                .catch(() => {});
            }
            activeAnalysisCancellations.delete(cancelAnalysis);
            student.aiInFlight.delete(snapshotId);
            activeAnalyses--;
          }
        };
        if (job) {
          void runAnalysis().catch(() =>
            job.finish(500, { error: "AI 분석 실패" }),
          );
          sendJson(response, 202, { jobId });
          return;
        }
        return await runAnalysis();
      }
      return sendJson(response, 404, { error: "Not found" });
    } catch (error) {
      if (!response.headersSent) {
        const clientError = error instanceof RequestBodyError;
        const status = clientError ? error.status : 500;
        log(clientError ? "warn" : "error", "request_failed", {
          method: request.method,
          code: error.code ?? "REQUEST_PROCESSING_FAILED",
          stage: error.stage ?? "request_handler",
          errorType: error.name,
          filePath: error.path,
          syscall: error.syscall,
          statusCode: status,
        });
        sendJson(response, status, {
          error: clientError ? error.message : "서버 내부 처리 실패",
          code: clientError ? error.code : "REQUEST_PROCESSING_FAILED",
        });
      } else response.end();
    }
  };
  // 조교 호출 시 현재 오류를 읽기 전용 Agent로 자동 분석한다.
  handler.analyzeHelp = async (student, helpRequest = null) => {
    const snapshotId = diagnosableSnapshotId(student);
    if (closing || !snapshotId || !errorAnalyzer.configured) return;
    student.aiInFlight ??= new Set();
    if (student.aiInFlight.size || activeAnalyses >= analysisLimit) return;
    const snapshot = student.workSnapshots.find(
      (item) => item.id === snapshotId,
    );
    const sessionId = student.telemetrySessionId;
    const analysisController = new AbortController();
    const cancelAnalysis = () => analysisController.abort();
    activeAnalysisCancellations.add(cancelAnalysis);
    const canSend = () =>
      !analysisController.signal.aborted &&
      students.get(student.seatId) === student &&
      student.telemetrySessionId === sessionId &&
      hasSnapshotConsent(student, snapshotId);
    const scopeMonitor = setInterval(() => {
      if (
        students.get(student.seatId) !== student ||
        student.telemetrySessionId !== sessionId ||
        !hasSnapshotConsent(student, snapshotId)
      ) {
        analysisController.abort();
      }
    }, 1000);
    scopeMonitor.unref();
    student.aiInFlight.add(snapshotId);
    activeAnalyses++;
    let capturePromise = Promise.resolve({ snapshot: null });
    let captureSaved = false;
    try {
      const eventSnapshot = telemetryStore
        ? JSON.parse(
            (
              await telemetryStore.loadDashboardWork(student, snapshotId)
            ).toString("utf8"),
          )
        : null;
      if (!canSend() || student.workSharingAllowed !== true) return;
      capturePromise = eventSnapshot
        ? captureDiagnosisSnapshot(
            eventSnapshot,
            student,
            agentTools,
            canSend,
            analysisController.signal,
            { telemetryStore, log },
          ).then(
            (captured) => ({ snapshot: captured }),
            (error) => ({ error }),
          )
        : Promise.resolve({ snapshot: null });
      const result = await errorAnalyzer.analyze(snapshot, {
        eventSnapshot,
        seatId: student.seatId,
        sessionId,
        runId: activityLogs.run.id,
        canSend,
        isScopeValid: canSend,
        signal: analysisController.signal,
        getMaxInputTokens: () => analysisSettings.get().maxInputTokens,
        getMaxTotalInputTokens: () =>
          analysisSettings.get().maxTotalInputTokens,
        invokeTool: (name, args, options) =>
          agentTools.invoke(student, name, args, canSend, options),
      });
      if (
        !canSend() ||
        result.budgetWarning ||
        result.verificationFailureReason === "model_preflight_failed"
      )
        return;
      const capturedOutcome = await capturePromise;
      if (!canSend() || student.workSharingAllowed !== true) return;
      if (capturedOutcome.error) {
        log("warn", "ai_diagnosis_snapshot_capture_failed", {
          seatId: student.seatId,
          snapshotId,
          code: capturedOutcome.error.code ?? "unknown",
        });
      }
      const diagnosisSnapshot =
        capturedOutcome.snapshot ?? incompleteDiagnosisSnapshot(eventSnapshot);
      const analysis = {
        ...result,
        snapshotId,
        capturedAt: snapshot.capturedAt,
        analyzedAt: new Date().toISOString(),
        trigger: "help_requested",
        ...(helpRequest?.id ? { helpRequestId: helpRequest.id } : {}),
      };
      activityLogs.recordAnalysis(student, analysis);
      saveDiagnosis(
        student,
        analysis,
        diagnosisSnapshot,
        telemetryStore,
        false,
        log,
      );
      captureSaved = true;
      setAiResult(student, snapshotId, analysis);
      notify("activity-logs-changed", {});
      notify("work:changed", { seatId: student.seatId });
      notify("diagnosis-history-changed", { seatId: student.seatId });
    } catch (error) {
      if (closing) return;
      log("warn", "automatic_analysis_failed", {
        seatId: student.seatId,
        code: error.code ?? "unknown",
      });
    } finally {
      clearInterval(scopeMonitor);
      analysisController.abort();
      if (!captureSaved)
        void capturePromise
          .then(({ snapshot }) => discardDiagnosisSnapshot(snapshot))
          .catch(() => {});
      activeAnalysisCancellations.delete(cancelAnalysis);
      student.aiInFlight.delete(snapshotId);
      activeAnalyses--;
    }
  };
  handler.prune = () => {
    analysisJobs.prune();
    // 만료된 승인 대기 진단 스냅샷을 주기적으로 비워 대용량 메모리 잔류를 방지한다.
    for (const student of students.values()) {
      prunePendingDiagnosisSnapshots(student);
    }
  };
  handler.close = () => {
    if (closing) return;
    closing = true;
    for (const cancel of activeAnalysisCancellations) cancel();
    activeAnalysisCancellations.clear();
    allowedFilesCache.clear();
    analysisJobs.close();
    for (const student of students.values())
      clearPendingDiagnosisSnapshots(student);
  };
  return handler;
}
