const { performance } = require("node:perf_hooks");

// 도구가 취소를 무시하더라도 대기를 종료하고 늦은 결과를 폐기한다.
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      Promise.resolve(promise).catch(() => {});
      reject(signal.reason);
      return;
    }
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

async function runAgentTool(
  job,
  {
    invoke,
    deliver,
    signal,
    canSend,
    executeLimitMs = 12000,
    reserveMs = 5000,
  },
) {
  if (
    !Number.isFinite(job.remainingMs) ||
    job.remainingMs <= reserveMs ||
    signal.aborted ||
    !canSend()
  )
    return false;
  const totalMs = Math.min(30000, job.remainingMs);
  const deadline = performance.now() + totalMs;
  const deadlineSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(Math.max(1, Math.floor(totalMs))),
  ]);
  const executionSignal = AbortSignal.any([
    deadlineSignal,
    AbortSignal.timeout(
      Math.max(1, Math.floor(Math.min(executeLimitMs, totalMs - reserveMs))),
    ),
  ]);
  let result;
  try {
    const data = await abortable(
      Promise.resolve().then(() => {
        executionSignal.throwIfAborted();
        return invoke(job.name, job.args, executionSignal);
      }),
      executionSignal,
    );
    const normalizedData = data === undefined ? null : data;
    const json = JSON.stringify(normalizedData);
    result =
      Buffer.byteLength(json) <= 96000
        ? {
            ok: true,
            data: normalizedData,
            observedAt: new Date().toISOString(),
          }
        : {
            ok: false,
            error: "Tool result exceeds size limit; request a narrower range.",
          };
  } catch (error) {
    const permanent =
      !executionSignal.aborted &&
      error?.permanent === true &&
      error.code === "UNSUPPORTED_FILE";
    result = {
      ok: false,
      ...(permanent ? { permanent: true, code: "UNSUPPORTED_FILE" } : {}),
      error: executionSignal.aborted
        ? "Student tool execution timed out or was cancelled."
        : "Tool unavailable, invalid arguments, or workspace access denied.",
    };
  }
  if (deadlineSignal.aborted || !canSend()) return false;
  const response = await deliver(result, {
    signal: deadlineSignal,
    remainingMs: () => Math.max(0, deadline - performance.now()),
  });
  return response.accepted === true;
}
module.exports = { runAgentTool };
