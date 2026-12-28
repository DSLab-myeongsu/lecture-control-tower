const WORKER_RESULT = "lct:worker-result";

// Node --watch의 파일 감시 알림과 애플리케이션 응답을 명시적으로 구분한다.
export function postWorkerResult(port, result) {
  port.postMessage({ type: WORKER_RESULT, result });
}

export function onWorkerResult(worker, callback) {
  const receive = (message) => {
    if (message?.type !== WORKER_RESULT) return;
    worker.off("message", receive);
    callback(message.result);
  };
  worker.on("message", receive);
  return () => worker.off("message", receive);
}
