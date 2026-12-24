const fs = require("node:fs/promises");
const { join } = require("node:path");
const { randomUUID, createHash } = require("node:crypto");

const MAX_QUEUE_BYTES = 512 * 1024 * 1024;
const MAX_PENDING_WRITES = 8;
const snapshotName = /^([a-f0-9-]{36})(\.error)?\.json$/i;
// 새 오류는 기존 오류를 포함한 저장 이벤트보다 우선한다.
const prioritySnapshot = (snapshot) =>
  snapshot.trigger === "help_requested" ||
  /_error$/.test(snapshot.trigger ?? "") ||
  (snapshot.trigger === "connected" && snapshot.hasError === true);

// 동일 강의·URL·좌석·워크스페이스·동의 범위에서만 실행 간 전송을 복구한다.

function snapshotQueueScope(session, workspaceScope) {
  const deliveryScope = session.lectureId
    ? `lecture:${session.lectureId}`
    : session.runId;
  const scope = [
    "official-vscode-v2",
    session.clientId ?? null,
    session.serverUrl,
    deliveryScope,
    session.seatId,
    session.aiAnalysisAllowed,
    [...workspaceScope].sort(),
  ];
  // 초기화된 좌석의 새 사용자가 이전 배치의 미전송 작업을 이어받지 않도록 한다.
  if (session.layoutGeneration && session.layoutGeneration !== "initial")
    scope.push(session.layoutGeneration);
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex");
}

// 스냅샷별 파일로 저장하고 거부 기록은 별도로 유지한다.
async function loadSnapshotQueue(
  directory,
  { maxBytes = MAX_QUEUE_BYTES, priorityCache = new Map(), shouldPruneRejected = true } = {},
) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const rejectedDirectory = join(directory, "rejected");
  await fs.mkdir(rejectedDirectory, { recursive: true, mode: 0o700 });
  const entries = new Map();
  let usedBytes = 0;
  let writes = 0;
  for (const location of [directory, rejectedDirectory]) {
    for (const name of await fs.readdir(location)) {
      if (location === directory && /^[a-f0-9-]{36}\.tmp$/i.test(name)) {
        // 다른 확장 호스트의 진행 중인 쓰기를 보호한다.
        const temporaryPath = join(location, name);
        const metadata = await fs.stat(temporaryPath).catch(() => null);
        if (metadata?.isFile() && Date.now() - metadata.mtimeMs > 86400000)
          await fs.rm(temporaryPath, { force: true });
        continue;
      }
      if (!snapshotName.test(name)) continue;
      const metadata = await fs.stat(join(location, name));
      if (!metadata.isFile()) continue;
      if (location === directory) {
        const [, id, errorSuffix] = snapshotName.exec(name);

        usedBytes += metadata.size;
        let priority = Boolean(errorSuffix);
        if (!priority) {
          const cached = priorityCache.get(name);
          if (
            cached &&
            cached.size === metadata.size &&
            cached.mtimeMs === metadata.mtimeMs
          ) {
            priority = cached.priority;
          } else {
            const handle = await fs.open(join(location, name), "r");
            try {
              const header = Buffer.alloc(512);
              const { bytesRead } = await handle.read(
                header,
                0,
                header.length,
                0,
              );
              const match =
                /^\{"dashboardVersion":1,(?:"environment":\{[^}]*\},)?"id":"[^"]+","capturedAt":"[^"]+","trigger":"([^"]+)","hasError":(true|false)/.exec(
                  header.toString("utf8", 0, bytesRead),
                );
              if (match)
                priority = prioritySnapshot({
                  trigger: match[1],
                  hasError: match[2] === "true",
                });
            } finally {
              await handle.close();
            }
            priorityCache.set(name, {
              size: metadata.size,
              mtimeMs: metadata.mtimeMs,
              priority,
            });
          }
        }
        entries.set(id, {
          name,
          priority,
          size: metadata.size,
          time: metadata.mtimeMs,
        });
      }
    }
  }

  async function pruneRejected() {
    const records = [];
    for (const name of await fs.readdir(rejectedDirectory)) {
      if (!snapshotName.test(name)) continue;
      const path = join(rejectedDirectory, name);
      const info = await fs.stat(path);
      if (info.isFile())
        records.push({ path, size: info.size, time: info.mtimeMs });
    }
    let total = records.reduce((sum, record) => sum + record.size, 0);
    for (const record of records.sort((a, b) => a.time - b.time)) {
      if (total <= maxBytes && Date.now() - record.time <= 30 * 86400000)
        continue;
      await fs.rm(record.path, { force: true });
      total -= record.size;
    }
  }
  for (const name of priorityCache.keys()) {
    const match = snapshotName.exec(name);
    if (!match || !entries.has(match[1])) priorityCache.delete(name);
  }
  if (shouldPruneRejected) await pruneRejected();
  const reserved = new Set();
  // 재시작 후에도 FIFO를 유지하도록 단조 증가하는 기록 시각을 보존한다.
  let lastEnqueuedAt = Math.max(
    0,
    ...[...entries.values()].map((entry) => entry.time),
  );
  async function enqueue(snapshot) {
    if (!/^[a-f0-9-]{36}$/i.test(snapshot.id))
      throw Error("Invalid snapshot ID");
    if (entries.has(snapshot.id) || reserved.has(snapshot.id)) return;
    if (writes >= MAX_PENDING_WRITES)
      throw Error("Snapshot disk queue is busy");
    const payload = JSON.stringify(snapshot);
    const size = Buffer.byteLength(payload);
    const priority = prioritySnapshot(snapshot);

    // 서버 확인을 받지 못한 스냅샷은 자동 삭제하지 않는다.
    const errorReserveBytes = Math.min(
      Math.floor(maxBytes / 2),
      256 * 1024 * 1024,
    );

    const urgentReserveBytes = Math.min(
      Math.floor(maxBytes / 8),
      64 * 1024 * 1024,
    );

    const capacity =
      snapshot.trigger === "help_requested"
        ? maxBytes + urgentReserveBytes * 2
        : priority
          ? maxBytes + urgentReserveBytes
          : maxBytes - errorReserveBytes;
    if (usedBytes + size > capacity)
      throw Error("Snapshot disk queue capacity exceeded");
    usedBytes += size;
    writes++;
    reserved.add(snapshot.id);
    const temporary = join(directory, `${randomUUID()}.tmp`);
    const name = `${snapshot.id}${priority ? ".error" : ""}.json`;
    const enqueueTime = (lastEnqueuedAt = Math.max(
      Date.now(),
      Math.ceil(lastEnqueuedAt) + 2,
    ));
    try {
      await fs.writeFile(temporary, payload, {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      await fs.utimes(temporary, enqueueTime / 1000, enqueueTime / 1000);
      await fs.rename(temporary, join(directory, name));
      entries.set(snapshot.id, { name, priority, size, time: enqueueTime });
    } catch (error) {
      usedBytes -= size;
      throw error;
    } finally {
      writes--;
      reserved.delete(snapshot.id);
      await fs.rm(temporary, { force: true }).catch(() => {});
    }
  }
  async function pending({ fileBackedAbove = Infinity } = {}) {
    while (entries.size) {
      let selected;
      const now = Date.now();
      const effectivePriority = (entry) => entry.priority || now - entry.time >= 60000;
      // 전체 정렬 없이 우선순위와 FIFO 순서에 맞는 항목을 선택한다.
      for (const candidate of entries) {
        if (
          !selected ||
          Number(effectivePriority(candidate[1])) > Number(effectivePriority(selected[1])) ||
          (effectivePriority(candidate[1]) === effectivePriority(selected[1]) &&
            candidate[1].time < selected[1].time)
        )
          selected = candidate;
      }
      const [id] = selected;
      try {
        const path = join(directory, entries.get(id).name);
        const size = entries.get(id).size;

        if (size > fileBackedAbove) return [{ id, queueFile: { path, size } }];
        const snapshot = JSON.parse(await fs.readFile(path, "utf8"));
        if (!snapshot || snapshot.id !== id)
          throw new SyntaxError("Invalid queued snapshot");
        return [snapshot];
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        await reject([id]);
      }
    }
    return [];
  }
  async function acknowledge(ids) {
    for (const id of ids) {
      const entry = entries.get(id);
      if (!entry) continue;
      await fs.rm(join(directory, entry.name), { force: true });
      entries.delete(id);
      usedBytes -= entry.size;
    }
  }
  async function reject(ids) {
    for (const id of ids) {
      if (!entries.has(id)) continue;
      const { name } = entries.get(id);
      await fs.rename(join(directory, name), join(rejectedDirectory, name));
      usedBytes -= entries.get(id).size;
      entries.delete(id);
    }
    await pruneRejected();
  }
  return {
    enqueue, pending, acknowledge, reject, size: () => entries.size,
    // 일반 스냅샷을 저장할 여유가 생긴 뒤 복구 수집을 허용한다.
    canRecover: () => writes < MAX_PENDING_WRITES &&
      usedBytes < maxBytes - Math.min(Math.floor(maxBytes / 2), 256 * 1024 * 1024),
  };
}
function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM은 다른 권한의 활성 프로세스를 의미하므로 살아 있는 것으로 간주한다.
    return error?.code !== "ESRCH";
  }
}

async function tryBreakStaleLock(lockPath) {
  const before = await fs.stat(lockPath).catch(() => null);
  if (!before?.isFile()) return false;
  const content = await fs.readFile(lockPath, "utf8").catch(() => null);
  if (content === null) return false;
  const trimmed = content.trim();
  const pid = /^[0-9]+$/.test(trimmed) ? Number(trimmed) : NaN;
  const staleByPid = Number.isSafeInteger(pid) && !isProcessAlive(pid);
  const staleByAge = !Number.isSafeInteger(pid) && Date.now() - before.mtimeMs > 60000;
  if (!staleByPid && !staleByAge) return false;
  const after = await fs.stat(lockPath).catch(() => null);
  if (!after || after.ino !== before.ino) return false;
  await fs.unlink(lockPath).catch(() => {});
  return true;
}

// 프로세스별 메모리 대신 디스크 상태를 잠금 안에서 다시 확인한다.
async function createSnapshotQueue(directory, options = {}) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, ".queue.lock");
  let queue;
  let lastCanRecover = true;
  let lastCanRecoverCheckedAt = 0;
  const priorityCache = new Map();
  async function transaction(operation, { shouldPruneRejected = false } = {}) {
    const deadline = Date.now() + 30000;
    const ownerPath = join(directory, `${randomUUID()}.owner`);
    await fs.writeFile(ownerPath, String(process.pid), { flag: "wx", mode: 0o600 });
    try {
      while (true) {
        try {
          await fs.link(ownerPath, lockPath);
          break;
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          // 살아 있는 소유자의 잠금은 강제로 해제하지 않으며 종료된 소유자의 stale lock만 복구한다.
          if (await tryBreakStaleLock(lockPath)) continue;
          if (Date.now() >= deadline) throw Error("Snapshot queue lock busy");
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      try {
        queue = await loadSnapshotQueue(directory, { ...options, priorityCache, shouldPruneRejected });
        return await operation(queue);
      } finally {
        if (queue) {
          lastCanRecover = queue.canRecover();
          lastCanRecoverCheckedAt = Date.now();
        }
        await fs.unlink(lockPath).catch(() => {});
      }
    } finally {
      await fs.rm(ownerPath, { force: true });
    }
  }
  await transaction(() => {}, { shouldPruneRejected: true });
  return {
    enqueue: (snapshot) => transaction((current) => current.enqueue(snapshot)),
    pending: (options) => transaction((current) => current.pending(options)),
    acknowledge: (ids) => transaction((current) => current.acknowledge(ids)),
    reject: (ids) => transaction((current) => current.reject(ids)),
    size: () => queue.size(),
    // 포화 직후에는 불필요한 전체 재수집을 억제하고, 일정 주기가 지나면 다른 호스트의 공간 확보 여부를 재확인한다.
    canRecover: () =>
      lastCanRecover || Date.now() - lastCanRecoverCheckedAt >= 15000,
  };
}
async function createScopedSnapshotQueue(root, session, getWorkspaceScope) {
  const queues = new Map();
  const openedQueues = new Map();
  const idToScope = new Map();
  const scopeKey = () => snapshotQueueScope(session, getWorkspaceScope());
  function open(scope) {
    if (!queues.has(scope)) {
      const pending = createSnapshotQueue(join(root, scope));
      queues.set(scope, pending);
      pending.then(
        (queue) => openedQueues.set(scope, queue),
        () => {},
      );
      pending.catch(() => {
        if (queues.get(scope) === pending) queues.delete(scope);
      });
    }
    return queues.get(scope);
  }
  await open(scopeKey());
  const allQueues = async () => Promise.all(queues.values());
  return {
    // 이벤트 발생 당시 작업 공간에 스냅샷을 귀속한다.
    bindCapture() {
      const scope = scopeKey();
      return async (snapshot) => {
        await (await open(scope)).enqueue(snapshot);
        if (snapshot?.id) idToScope.set(snapshot.id, scope);
      };
    },
    async pending(options) {
      // 이전 작업 공간은 다시 선택될 때만 전송한다.
      const scope = scopeKey();
      const items = await (await open(scope)).pending(options);
      for (const item of items)
        if (item?.id) idToScope.set(item.id, scope);
      return scope === scopeKey() ? items : [];
    },
    async acknowledge(ids) {
      if (!ids?.length) return;
      const byScope = new Map();
      const unknown = [];
      for (const id of ids) {
        const scope = idToScope.get(id);
        if (scope && queues.has(scope)) {
          if (!byScope.has(scope)) byScope.set(scope, []);
          byScope.get(scope).push(id);
        } else unknown.push(id);
      }
      for (const [scope, scopedIds] of byScope)
        await (await open(scope)).acknowledge(scopedIds);
      if (unknown.length)
        for (const queue of await allQueues()) await queue.acknowledge(unknown);
      for (const id of ids) idToScope.delete(id);
    },
    async reject(ids) {
      if (!ids?.length) return;
      const byScope = new Map();
      const unknown = [];
      for (const id of ids) {
        const scope = idToScope.get(id);
        if (scope && queues.has(scope)) {
          if (!byScope.has(scope)) byScope.set(scope, []);
          byScope.get(scope).push(id);
        } else unknown.push(id);
      }
      for (const [scope, scopedIds] of byScope)
        await (await open(scope)).reject(scopedIds);
      if (unknown.length)
        for (const queue of await allQueues()) await queue.reject(unknown);
      for (const id of ids) idToScope.delete(id);
    },
    canRecover: () => openedQueues.get(scopeKey())?.canRecover() ?? true,
    size: () => openedQueues.get(scopeKey())?.size() ?? 0,
  };
}
module.exports = {
  createSnapshotQueue,
  snapshotQueueScope,
  createScopedSnapshotQueue,
};
