const JOB_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LEASE_MS = 300_000;
const RETENTION_MS = 300_000;
const MAX_JOBS = 64;

export function validAnalysisJobId(jobId) {
  return typeof jobId === "string" && JOB_ID.test(jobId);
}

// 작업과 HTTP 응답의 수명을 분리하고, 조회가 중단된 작업은 자동 취소한다.
export function createAnalysisJobs({
  now = Date.now,
  leaseMs = LEASE_MS,
} = {}) {
  const jobs = new Map();
  function prune() {
    for (const [id, job] of jobs) {
      if (
        (job.result && now() - job.completedAt >= RETENTION_MS) ||
        (!job.result && now() - job.lastSeen >= leaseMs)
      ) {
        job.controller.abort();
        job.discard();
        jobs.delete(id);
      }
    }
  }
  function get(id, { touch = true } = {}) {
    prune();
    const job = jobs.get(id);
    if (job && touch) job.lastSeen = now();
    return job;
  }
  function start(id, context) {
    prune();
    if (jobs.size >= MAX_JOBS || jobs.has(id)) return null;
    const job = {
      ...context,
      controller: new AbortController(),
      lastSeen: now(),
      result: null,
      discard() {
        const confirmationToken = job.result?.body?.confirmationToken;
        if (confirmationToken) context.cancelApproval(confirmationToken);
      },
      finish(status, body) {
        if (job.result) return;
        job.result = { status, body };
        job.completedAt = now();
      },
    };
    jobs.set(id, job);
    return job;
  }
  function cancel(id) {
    const job = get(id, { touch: false });
    if (!job) return false;
    job.controller.abort();
    job.discard();
    // 완료 후 취소하더라도 승인 토큰과 결과를 다시 제공하지 않는다.
    job.result = { status: 409, body: { error: "AI 분석이 취소되었습니다." } };
    job.completedAt = now();
    return true;
  }
  function close() {
    for (const job of jobs.values()) {
      job.controller.abort();
      job.discard();
    }
    jobs.clear();
  }
  return { get, start, cancel, prune, close };
}
