import { existsSync } from "node:fs";
import { readdir, readFile, lstat, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { journalRunRoot } from "../src/storage/runPaths.js";

const runName = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_[a-f0-9-]{36}$/i;
const runtimeLogFile = /^runtime(?:\.\d{6})?\.jsonl$/i;
const reportRuntimeArchiveFile = /^report-runtime\.\d{6}\.jsonl$/i;

async function runtimeLogFiles(runRootDirectory) {
  const entries = await readdir(runRootDirectory, { withFileTypes: true }).catch(
    (error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !runtimeLogFile.test(entry.name)) continue;
    const entryPath = join(runRootDirectory, entry.name);
    const info = await lstat(entryPath);
    if (!info.isFile()) continue;
    files.push({ name: entry.name, path: entryPath, bytes: info.size });
  }
  return files;
}
async function directorySize(directory) {
  let totalBytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (entry.isSymbolicLink())
      throw new Error("Symbolic link in telemetry run");
    if (entry.isDirectory()) totalBytes += await directorySize(entryPath);
    else if (entry.isFile()) totalBytes += (await lstat(entryPath)).size;
    else throw new Error("Unsupported telemetry file");
  }
  return totalBytes;
}

const EMPTY_RUN_METADATA_FILES = new Set([
  "session.json",
  "help-session.json",
  "seat-layout.json",
  "session-revocations.json",
  "analysis-settings.json",
]);
const EMPTY_RUN_ZERO_BYTE_LOGS = new Set([
  "activity.jsonl",
  "help-requests.jsonl",
]);

export async function canPruneEmptyRunDirectory(runDir) {
  const remaining = await readdir(runDir, { withFileTypes: true }).catch(
    () => [],
  );
  if (remaining.length === 0) return true;
  const checks = await Promise.all(
    remaining.map(async (entry) => {
      if (!entry.isFile()) return false;
      if (EMPTY_RUN_METADATA_FILES.has(entry.name)) return true;
      if (EMPTY_RUN_ZERO_BYTE_LOGS.has(entry.name)) {
        const info = await lstat(join(runDir, entry.name)).catch(() => null);
        return Boolean(info && info.size === 0);
      }
      return false;
    }),
  );
  return checks.every(Boolean);
}

export async function planTelemetryPrune(
  root,
  {
    retentionDays,
    maxBytes,
    now = Date.now(),
    nested = false,
    includeRuntimeLogs = false,
    includeAttachments = false,
  } = {},
) {
  if (retentionDays === undefined && maxBytes === undefined)
    throw Error("Specify --days or --max-gib");
  if (
    retentionDays !== undefined &&
    (!Number.isFinite(retentionDays) || retentionDays <= 0)
  )
    throw Error("Invalid retention days");
  if (
    maxBytes !== undefined &&
    (!Number.isSafeInteger(maxBytes) || maxBytes <= 0)
  )
    throw Error("Invalid storage limit");
  const runs = [],
    skipped = [];
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (runName.test(entry.name)) {
      candidates.push({
        id: entry.name,
        runId: entry.name,
        runDirectory: nested
          ? join(root, entry.name, "telemetry")
          : join(root, entry.name),
      });
    } else if (nested) {
      // 통합 실행 저장소 기본 경로(<root>/<강의명>/<runId>/telemetry)도 함께 탐색한다.
      const lectureEntries = await readdir(join(root, entry.name), {
        withFileTypes: true,
      }).catch(() => []);
      for (const child of lectureEntries) {
        if (!child.isDirectory() || !runName.test(child.name)) continue;
        candidates.push({
          id: join(entry.name, child.name),
          runId: child.name,
          runDirectory: join(root, entry.name, child.name, "telemetry"),
        });
      }
    }
  }
  for (const candidate of candidates) {
    const { id, runId, runDirectory } = candidate;
    const hasTelemetry =
      !nested ||
      Boolean(
        (
          await lstat(runDirectory).catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          })
        )?.isDirectory(),
      );
    const extraLogs =
      nested && includeRuntimeLogs
        ? await runtimeLogFiles(join(root, id))
        : [];
    const attachmentsDirectory = join(root, id, "attachments");
    const hasAttachments =
      nested &&
      includeAttachments &&
      Boolean(
        (
          await lstat(attachmentsDirectory).catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          })
        )?.isDirectory(),
      );
    if (!hasTelemetry && !extraLogs.length && !hasAttachments) continue;
    try {
      let startedAt;
      let telemetryBytes = 0;
      if (hasTelemetry) {
        const sessionPath = join(runDirectory, "session.json");
        if (!(await lstat(sessionPath)).isFile())
          throw Error("Invalid session file");
        const session = JSON.parse(await readFile(sessionPath, "utf8"));
        startedAt = Date.parse(session.startedAt);
        if (session.id !== runId || !Number.isFinite(startedAt))
          throw Error("Invalid run metadata");
        telemetryBytes = await directorySize(runDirectory);
      } else {
        const isoMatch = runId.match(
          /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/,
        );
        startedAt = isoMatch
          ? Date.parse(`${isoMatch[1]}:${isoMatch[2]}:${isoMatch[3]}.${isoMatch[4]}Z`)
          : NaN;
        if (!Number.isFinite(startedAt))
          throw Error("Invalid runtime-log-only run metadata");
      }
      const runtimeLogBytes = extraLogs.reduce((sum, f) => sum + f.bytes, 0);
      const attachmentBytes = hasAttachments
        ? await directorySize(attachmentsDirectory)
        : 0;
      runs.push({
        id,
        startedAt,
        hasTelemetry,
        bytes: telemetryBytes + runtimeLogBytes + attachmentBytes,
        ...(extraLogs.length
          ? { runtimeLogs: extraLogs.map((f) => f.name) }
          : {}),
        ...(hasAttachments ? { hasAttachments: true } : {}),
      });
    } catch {
      skipped.push(id);
    }
  }
  runs.sort(
    (first, second) =>
      first.startedAt - second.startedAt || first.id.localeCompare(second.id),
  );
  const totalBytes = runs.reduce((total, run) => total + run.bytes, 0);
  let remainingBytes = totalBytes;
  const remove = [];

  for (const run of runs.slice(0, -1)) {
    const expired =
      retentionDays !== undefined &&
      now - run.startedAt >= retentionDays * 86400000;
    const overQuota = maxBytes !== undefined && remainingBytes > maxBytes;
    if (expired || overQuota) {
      remove.push(run);
      remainingBytes -= run.bytes;
    }
  }
  return {
    remove,
    totalBytes,
    remainingBytes,
    skipped,
    quotaMet:
      skipped.length === 0 &&
      (maxBytes === undefined || remainingBytes <= maxBytes),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const { values } = parseArgs({
      options: {
        root: { type: "string" },
        "lecture-runs": { type: "boolean", default: false },
        "include-runtime-logs": { type: "boolean", default: false },
        "include-attachments": { type: "boolean", default: false },
        "prune-empty-runs": { type: "boolean", default: false },
        days: { type: "string" },
        "max-gib": { type: "string" },
        apply: { type: "boolean", default: false },
        "server-stopped": { type: "boolean", default: false },
      },
    });
    if (values.apply && !values["server-stopped"])
      throw Error(
        "Stop all LCT servers and pass --server-stopped before applying",
      );
    const legacyRoot = fileURLToPath(
      new URL("../data/student-telemetry", import.meta.url),
    );
    const unifiedRoot = resolve(
      process.env.ACTIVITY_LOG_FILE
        ? journalRunRoot(process.env.ACTIVITY_LOG_FILE)
        : fileURLToPath(new URL("../data/activity-logs", import.meta.url)),
    );
    const useUnifiedDefault =
      !values.root &&
      !process.env.TELEMETRY_ROOT &&
      !values["lecture-runs"] &&
      existsSync(unifiedRoot);
    if (useUnifiedDefault && existsSync(legacyRoot)) {
      console.error(
        `Warning: both unified (${unifiedRoot}) and legacy (${legacyRoot}) roots exist; selecting unified root by default. Pass --root ${legacyRoot} to prune legacy telemetry.`,
      );
    }
    const nested = values["lecture-runs"] || useUnifiedDefault;
    const root = resolve(
      values.root ??
        process.env.TELEMETRY_ROOT ??
        (useUnifiedDefault ? unifiedRoot : legacyRoot),
    );
    const envRetentionDays =
      values.days === undefined &&
      values["max-gib"] === undefined &&
      process.env.RUN_LOG_RETENTION_DAYS !== undefined
        ? Number(process.env.RUN_LOG_RETENTION_DAYS)
        : undefined;
    const effectiveRetentionDays =
      values.days !== undefined
        ? Number(values.days)
        : Number.isFinite(envRetentionDays) && envRetentionDays > 0
          ? envRetentionDays
          : undefined;
    const maxBytesLimit =
      values["max-gib"] === undefined
        ? undefined
        : Math.floor(Number(values["max-gib"]) * 1024 ** 3);
    const plan = await planTelemetryPrune(root, {
      nested,
      includeRuntimeLogs: values["include-runtime-logs"],
      includeAttachments: values["include-attachments"],
      retentionDays: effectiveRetentionDays,
      maxBytes: maxBytesLimit,
    });
    const reportLogDir = resolve(
      fileURLToPath(new URL("../../report/data", import.meta.url)),
    );
    const expiredReportLogs = [];
    if (
      values["include-runtime-logs"] &&
      (effectiveRetentionDays !== undefined || maxBytesLimit !== undefined) &&
      existsSync(reportLogDir)
    ) {
      const cutoffMs =
        effectiveRetentionDays !== undefined
          ? Date.now() - effectiveRetentionDays * 24 * 60 * 60 * 1000
          : null;
      const entries = await readdir(reportLogDir, { withFileTypes: true }).catch(
        () => [],
      );
      const archives = [];
      for (const entry of entries) {
        if (!entry.isFile() || !reportRuntimeArchiveFile.test(entry.name))
          continue;
        const fullPath = join(reportLogDir, entry.name);
        const info = await lstat(fullPath);
        if (info.isFile()) {
          archives.push({
            name: entry.name,
            path: fullPath,
            bytes: info.size,
            mtimeMs: info.mtimeMs,
          });
        }
      }
      archives.sort(
        (first, second) =>
          first.mtimeMs - second.mtimeMs || first.name.localeCompare(second.name),
      );
      let combinedRemaining =
        plan.remainingBytes + archives.reduce((sum, item) => sum + item.bytes, 0);
      for (const archive of archives) {
        const expired = cutoffMs !== null && archive.mtimeMs < cutoffMs;
        const overQuota =
          maxBytesLimit !== undefined && combinedRemaining > maxBytesLimit;
        if (expired || overQuota) {
          expiredReportLogs.push({
            name: archive.name,
            path: archive.path,
            bytes: archive.bytes,
          });
          combinedRemaining -= archive.bytes;
        }
      }
    }
    if (values.apply && plan.skipped.length)
      throw Error(
        "Invalid run metadata detected; resolve skipped runs before deletion",
      );
    if (values.apply) {
      for (const run of plan.remove) {
        if (run.hasTelemetry !== false) {
          await rm(
            nested
              ? join(root, run.id, "telemetry")
              : join(root, run.id),
            { recursive: true, force: true },
          );
        }
        if (nested && values["include-runtime-logs"] && run.runtimeLogs) {
          for (const name of run.runtimeLogs) {
            await rm(join(root, run.id, name), { force: true });
          }
        }
        if (nested && values["include-attachments"] && run.hasAttachments) {
          await rm(join(root, run.id, "attachments"), {
            recursive: true,
            force: true,
          });
        }
        if (nested && values["prune-empty-runs"]) {
          const runDir = join(root, run.id);
          const canRemoveRunDir = await canPruneEmptyRunDirectory(runDir);
          if (canRemoveRunDir) {
            await rm(runDir, { recursive: true, force: true });
            const parentDir = resolve(runDir, "..");
            if (parentDir !== root) {
              const parentEntries = await readdir(parentDir).catch(() => null);
              if (parentEntries && parentEntries.length === 0) {
                await rm(parentDir, { recursive: true, force: true });
              }
            }
          }
        }
      }
    }
    if (values.apply) {
      for (const logFile of expiredReportLogs) {
        await rm(logFile.path, { force: true });
      }
    }
    console.log(
      JSON.stringify(
        {
          mode: values.apply ? "applied" : "dry-run",
          ...plan,
          ...(expiredReportLogs.length
            ? {
                reportRuntimeLogs: expiredReportLogs.map(({ name, bytes }) => ({
                  name,
                  bytes,
                })),
              }
            : {}),
        },
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
