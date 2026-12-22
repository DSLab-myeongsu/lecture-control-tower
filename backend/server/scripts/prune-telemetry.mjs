import { readdir, readFile, lstat, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const runName = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z_[a-f0-9-]{36}$/i;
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

export async function planTelemetryPrune(
  root,
  { retentionDays, maxBytes, now = Date.now(), nested = false } = {},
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
  for (const entry of entries) {
    if (!entry.isDirectory() || !runName.test(entry.name)) continue;
    const runDirectory = nested
      ? join(root, entry.name, "telemetry")
      : join(root, entry.name);
    if (
      nested &&
      !(
        await lstat(runDirectory).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        })
      )?.isDirectory()
    )
      continue;
    try {
      const sessionPath = join(runDirectory, "session.json");
      if (!(await lstat(sessionPath)).isFile())
        throw Error("Invalid session file");
      const session = JSON.parse(await readFile(sessionPath, "utf8"));
      const startedAt = Date.parse(session.startedAt);
      if (session.id !== entry.name || !Number.isFinite(startedAt))
        throw Error("Invalid run metadata");
      runs.push({
        id: entry.name,
        startedAt,
        bytes: await directorySize(runDirectory),
      });
    } catch {
      skipped.push(entry.name);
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
    const root = resolve(
      values.root ??
        process.env.TELEMETRY_ROOT ??
        fileURLToPath(new URL("../data/student-telemetry", import.meta.url)),
    );
    const plan = await planTelemetryPrune(root, {
      nested: values["lecture-runs"],
      retentionDays:
        values.days === undefined ? undefined : Number(values.days),
      maxBytes:
        values["max-gib"] === undefined
          ? undefined
          : Math.floor(Number(values["max-gib"]) * 1024 ** 3),
    });
    if (values.apply && plan.skipped.length)
      throw Error(
        "Invalid run metadata detected; resolve skipped runs before deletion",
      );
    if (values.apply) {
      for (const run of plan.remove)
        await rm(
          values["lecture-runs"]
            ? join(root, run.id, "telemetry")
            : join(root, run.id),
          { recursive: true, force: false },
        );
    }
    console.log(
      JSON.stringify(
        { mode: values.apply ? "applied" : "dry-run", ...plan },
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
