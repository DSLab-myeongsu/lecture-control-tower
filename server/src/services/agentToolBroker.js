import { randomUUID } from "node:crypto";
import contract from "./vscodeTools.cjs";
const { validateCall, validateDashboardSourceCall } = contract;

// 분석·일반 조회 4개와 진단 이력 전용 조회 2개를 독립적으로 제한한다.
export function createAgentToolBroker({
  timeoutMs = 30000,
  now = Date.now,
  onPending = () => {},
  onCancelled = () => {},
} = {}) {
  const pending = new Map(),
    accepted = new WeakMap();
  function finish(student, job, result, error) {
    if (!pending.get(student)?.has(job.id)) return;
    pending.get(student).delete(job.id);
    if (!pending.get(student).size) pending.delete(student);
    clearTimeout(job.timer);
    job.signal?.removeEventListener("abort", job.abort);
    if (error) {
      job.reject(error);
      onCancelled(student);
    } else job.resolve(result);
  }
  function current(student) {
    const jobs = [...(pending.get(student)?.values() ?? [])];
    for (const job of jobs) {
      if (job.signal?.aborted || !job.canSend())
        finish(student, job, null, Error("Session changed"));
      else if (now() >= job.deadline)
        finish(student, job, null, Error("Student tool response timed out"));
    }
    return [...(pending.get(student)?.values() ?? [])];
  }
  return {
    invoke(
      student,
      name,
      args,
      canSend,
      { signal, remainingMs = timeoutMs, purpose = "analysis", captureId } = {},
    ) {
      if (
        signal?.aborted ||
        !canSend() ||
        !(
          validateCall(name, args) ||
          (purpose === "diagnosis" &&
            name === "find_workspace_files" &&
            Number.isSafeInteger(args?.offset) &&
            args.offset >= 0 &&
            validateCall(name, { ...args, offset: 0 })) ||
          (["dashboard", "diagnosis"].includes(purpose) &&
            validateDashboardSourceCall(name, args))
        ) ||
        remainingMs <= 0
      )
        return Promise.reject(Error("Tool unavailable"));
      if (
        current(student).filter(
          (job) => (job.purpose === "diagnosis") === (purpose === "diagnosis"),
        ).length >= (purpose === "diagnosis" ? 2 : 4)
      )
        return Promise.reject(
          Object.assign(Error("Tool unavailable"), {
            code: "TOOL_CAPACITY_BUSY",
          }),
        );
      return new Promise((resolve, reject) => {
        const duration = Math.min(timeoutMs, remainingMs);
        const job = {
          id: randomUUID(),
          name,
          args,
          purpose,
          captureId,
          resolve,
          reject,
          canSend,
          signal,
          deadline: now() + duration,
        };
        job.abort = () =>
          finish(student, job, null, Error("Analysis cancelled"));
        if (!pending.has(student)) pending.set(student, new Map());
        pending.get(student).set(job.id, job);
        job.timer = setTimeout(
          () =>
            finish(
              student,
              job,
              null,
              Error("Student tool response timed out"),
            ),
          duration,
        );
        job.timer.unref?.();
        signal?.addEventListener("abort", job.abort, { once: true });
        onPending(student);
      });
    },
    next(student) {
      return this.nextBatch(student)[0] ?? null;
    },
    nextBatch(student) {
      return current(student).map((job) => ({
        id: job.id,
        name: job.name,
        args: job.args,
        ...(job.purpose !== "analysis" ? { purpose: job.purpose } : {}),
        ...(job.purpose === "diagnosis" ? { captureId: job.captureId } : {}),
        remainingMs: Math.max(0, job.deadline - now()),
      }));
    },
    allowsDashboardResult(student, id) {
      return current(student).some(
        (job) => job.id === id && job.purpose === "dashboard",
      );
    },
    submit(student, id, result) {
      const job = current(student).find((item) => item.id === id);
      const receipts = accepted.get(student) ?? new Map();
      for (const [key, expires] of receipts)
        if (expires <= now()) receipts.delete(key);
      if (job) {
        receipts.set(id, now() + 60000);
        accepted.set(student, receipts);
        finish(student, job, result);
        return true;
      }
      return receipts.has(id);
    },
    cancel(student) {
      for (const job of current(student))
        finish(student, job, null, Error("Student disconnected"));
      accepted.delete(student);
    },
  };
}
