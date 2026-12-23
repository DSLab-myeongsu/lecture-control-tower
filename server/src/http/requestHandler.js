import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { findAnalysisEvent } from "../repositories/studentTelemetry.js";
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

  if (
    Object.hasOwn(telemetry, "analysisTargetId") &&
    (!telemetry.analysisTargetId ||
      !telemetry.errorEvidenceAt ||
      latest.analysisTargetId !== telemetry.analysisTargetId)
  )
    return null;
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
}) {
  let activeAnalyses = 0;
  let activeDetailReads = 0;
  const analysisJobs = createAnalysisJobs();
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
        if (view === "sync") {
          const after = Number(url.searchParams.get("after"));
          if (
            !student ||
            url.searchParams.get("sessionId") !== student.telemetrySessionId ||
            !url.searchParams.has("after") ||
            !Number.isSafeInteger(after) ||
            after < 0 ||
            after > syncEvents.length
          )
            return sendJson(response, 409, {
              error: "Session or cursor changed",
            });
          const events = syncEvents.slice(after, after + 32);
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
          if (activeDetailReads >= 2) {
            response.setHeader("Retry-After", "2");
            return sendJson(response, 429, {
              error: "Snapshot read capacity busy",
            });
          }
          activeDetailReads++;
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
            activeDetailReads--;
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
        // 스냅샷은 ID 단위로 불변이며 AI 상태도 버전에 포함한다.
        const etag =
          '"' +
          createHash("sha256")
            .update(
              JSON.stringify({
                sessionId: student?.telemetrySessionId ?? null,
                snapshotIds: workSnapshots.map((item) => item.id),
                syncCursor: syncEvents.length,
                liveWorkspace,
                ...aiAccess,
              }),
            )
            .digest("hex") +
          '"';
        response.setHeader("ETag", etag);
        if (request.headers["if-none-match"] === etag) {
          response.writeHead(304, { "Cache-Control": "no-store" });
          return response.end();
        }
        return sendJson(response, 200, {
          sessionId: student?.telemetrySessionId ?? null,
          items: workSnapshots,
          syncCursor: syncEvents.length,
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
          file.length > 1024 ||
          !Number.isSafeInteger(startLine) ||
          startLine < 1 ||
          (full &&
            (!Number.isSafeInteger(offset) ||
              offset < 0 ||
              (offset > 0 && !/^[a-f0-9]{64}$/.test(version ?? ""))))
        )
          return sendJson(response, 400, { error: "Invalid source request" });
        if (activeDetailReads >= 2)
          return sendJson(response, 429, {
            error: "Snapshot read capacity busy",
          });
        activeDetailReads++;
        const controller = new AbortController();
        const abort = () => controller.abort();
        response.once("close", abort);
        try {
          const snapshot = JSON.parse(
            (
              await telemetryStore.loadDashboardWork(student, snapshotId)
            ).toString("utf8"),
          );
          if (
            !(
              snapshot.projectFiles?.includes(file) ||
              snapshot.sources?.some((source) => source.file === file) ||
              snapshot.notebooks?.some((notebook) => notebook.file === file) ||
              snapshot.triggerFile === file ||
              snapshot.activeFile === file ||
              snapshot.openEditorFiles?.includes(file) ||
              snapshot.changedFiles?.some((item) => item.file === file) ||
              snapshot.diagnostics?.some((item) => item.file === file)
            ) ||
            !canSend()
          )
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
          if (!result?.ok || !canSend())
            return sendJson(response, 409, {
              error: "파일을 조회할 수 없습니다.",
            });
          return sendJson(response, 200, result.data);
        } catch {
          if (!response.destroyed)
            return sendJson(response, 503, {
              error: "파일을 조회할 수 없습니다.",
            });
        } finally {
          response.removeListener("close", abort);
          controller.abort();
          activeDetailReads--;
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
          runs: [activityLogs.run],
        });
      }
      // 대시보드 조회 및 내보내기는 현재 실행으로 제한한다.
      if (
        request.method === "GET" &&
        [
          "/api/dashboard/logs",
          "/api/dashboard/logs/export",
          "/api/dashboard/help-requests",
        ].includes(path)
      ) {
        const requestedRunId = url.searchParams.get("runId");
        const archiveRequest =
          showCallArchive && path === "/api/dashboard/help-requests";
        if (
          requestedRunId &&
          requestedRunId !== activityLogs.run.id &&
          !archiveRequest
        )
          return sendJson(response, 404, {
            error: "현재 서버 실행만 조회할 수 있습니다.",
          });
        if (path !== "/api/dashboard/help-requests") {
          url.searchParams.delete("lectureName");
          url.searchParams.delete("lectureId");
          url.searchParams.delete("search");
        }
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
      if (request.method === "GET" && path === "/api/dashboard/help-requests") {
        const runId = url.searchParams.get("runId") ?? activityLogs.run.id;
        const items = helpRequests.snapshot(runId);
        return items === null
          ? sendJson(response, 404, {
              error: "서버 실행 이력을 찾을 수 없습니다.",
            })
          : sendJson(response, 200, { runId, items });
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
          return sendJson(
            response,
            200,
            analysisSettings.set(maxInputTokens, maxTotalInputTokens),
          );
        }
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
        if (student)
          errorAnalyzer.cancelApproval?.(confirmationToken, {
            seatId,
            snapshotId,
            runId: activityLogs.run.id,
            sessionId: student.telemetrySessionId,
          });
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
            error:
              "현재 오류가 발생한 최신 작업 상태에서만 진단할 수 있습니다.",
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
        if (student.aiInFlight.size > 0 || activeAnalyses >= 2)
          return sendJson(response, 429, {
            error: "AI 분석이 진행 중입니다. 잠시 후 다시 시도하세요.",
          });
        const sessionId = student.telemetrySessionId;
        // 같은 오류가 미해결이면 이후 저장본 대신 해당 오류 이벤트의 근거를 사용한다.

        const errorEvidenceAt = student.telemetry?.errorEvidenceAt;
        const analysisTargetId = student.telemetry?.analysisTargetId;
        const legacyRecovery =
          analysisTargetId === undefined &&
          student.workSnapshots.some(
            (item) =>
              item.trigger === "error_resolved" &&
              (!errorEvidenceAt || item.capturedAt >= errorEvidenceAt),
          );
        const eventMetadata =
          (legacyRecovery
            ? null
            : findAnalysisEvent(student, errorEvidenceAt, analysisTargetId)) ??
          snapshotMetadata;
        const hasConsent = () =>
          students.get(seatId) === student &&
          student.telemetrySessionId === sessionId &&
          hasSnapshotConsent(student, snapshotId) &&
          eventMetadata.aiAllowedAtCapture === true;
        const isScopeValid = () =>
          hasConsent() &&
          diagnosableSnapshotId(student) === snapshotId &&
          student.telemetry?.errorEvidenceAt === errorEvidenceAt &&
          student.telemetry?.analysisTargetId === analysisTargetId;
        const job =
          jobId === undefined
            ? null
            : analysisJobs.start(jobId, {
                seatId,
                snapshotId,
                hasConsent,
                cancelApproval: (token) =>
                  errorAnalyzer.cancelApproval?.(token, {
                    seatId,
                    snapshotId,
                    runId: activityLogs.run.id,
                    sessionId,
                  }),
              });
        if (jobId !== undefined && !job)
          return sendJson(response, 429, {
            error: "분석 작업이 많습니다. 잠시 후 다시 시도하세요.",
          });
        student.aiInFlight.add(snapshotId);
        activeAnalyses++;
        log("info", "ai_analysis_preflight", { seatId, snapshotId });
        const analysisController = job?.controller ?? new AbortController();
        const cancelAnalysis = () => analysisController.abort();
        const reply = (status, body) =>
          job ? job.finish(status, body) : sendJson(response, status, body);
        const disconnected = () => !job && response.destroyed;
        // 동기 구버전만 HTTP 연결 종료에 묶고, 새 작업은 조회 lease로 관리한다.
        if (!job) {
          response.once("close", cancelAnalysis);
          if (response.destroyed) cancelAnalysis();
        }
        const scopeMonitor = setInterval(() => {
          analysisJobs.prune();
          if (!isScopeValid()) cancelAnalysis();
        }, 250);
        scopeMonitor.unref();
        const runAnalysis = async () => {
          try {
            const canSend = () =>
              !analysisController.signal.aborted && isScopeValid();
            const scopeChanged = () =>
              reply(
                409,
                hasConsent()
                  ? {
                      code: "ANALYSIS_SCOPE_CHANGED",
                      error: "오류 상태가 변경되어 진단을 종료했습니다.",
                    }
                  : { error: "수강생 연결 또는 공유 상태가 변경되었습니다." },
              );
            // 전체 작업 이력 대신 오류 이벤트의 불변 스냅샷만 읽는다.

            let eventSnapshot;
            if (confirmationToken == null) {
              const bytes = await telemetryStore.loadDashboardWork(
                student,
                eventMetadata.id,
              );
              if (!canSend()) return scopeChanged();
              eventSnapshot = JSON.parse(bytes.toString("utf8"));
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
            if (disconnected() || !canSend()) {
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
              if (disconnected()) return;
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
            activityLogs.recordAnalysis(student, analysis);
            notify("activity-logs-changed", {});
            student.aiResults.set(snapshotId, analysis);
            notify("work:changed", { seatId });
            log("info", "ai_analysis_completed", {
              seatId,
              snapshotId,
              analysisId: result.analysisId,
            });
            return reply(200, analysis);
          } catch (error) {
            if (disconnected()) return;
            if (!hasConsent())
              return reply(409, {
                error: "수강생 연결 또는 공유 상태가 변경되었습니다.",
              });
            if (!isScopeValid())
              return reply(409, {
                code: "ANALYSIS_SCOPE_CHANGED",
                error: "오류 상태가 변경되어 진단을 종료했습니다.",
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
            clearInterval(scopeMonitor);
            if (!job) response.removeListener("close", cancelAnalysis);
            cancelAnalysis();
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
  handler.prune = () => analysisJobs.prune();
  handler.close = () => analysisJobs.close();
  return handler;
}
