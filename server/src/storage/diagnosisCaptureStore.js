import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from "node:fs";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// 완전히 검증·마스킹된 파일만 순차 기록하고 최종 JSON은 스트리밍으로 조립한다.
export function createDiagnosisCaptureWriter(root, destinationFor) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(root, ".capture-"));
  const snapshotPath = join(staging, "snapshot.json");
  const fragments = {
    sources: join(staging, "sources.json"),
    notebooks: join(staging, "notebooks.json"),
  };
  const counts = { sources: 0, notebooks: 0 };
  let discarded = false;
  const discard = () => {
    if (discarded) return;
    rmSync(staging, { recursive: true, force: true });
    discarded = true;
  };
  return {
    async append(kind, entry) {
      await appendFile(
        fragments[kind],
        (counts[kind] ? "," : "") + JSON.stringify(entry),
        { mode: 0o600 },
      );
      counts[kind]++;
    },
    async finish(metadata, signal) {
      const { sources: _sources, notebooks: _notebooks, ...rest } = metadata;
      await writeFile(snapshotPath, JSON.stringify(rest).slice(0, -1), {
        mode: 0o600,
        flag: "wx",
      });
      for (const kind of ["sources", "notebooks"]) {
        signal?.throwIfAborted();
        await appendFile(snapshotPath, `,"${kind}":[`);
        if (counts[kind]) {
          for await (const chunk of createReadStream(fragments[kind])) {
            signal?.throwIfAborted();
            await appendFile(snapshotPath, chunk);
          }
        }
        await appendFile(snapshotPath, "]");
      }
      await appendFile(snapshotPath, "}", { flush: true });
      // 분석 ID는 수집 후 결정될 수 있어 최종 확정 전까지 비공개 임시 경로에 보존한다.
      return {
        diskDiagnosis: true,
        async load() {
          return JSON.parse(await readFile(snapshotPath, "utf8"));
        },
        commit(id) {
          renameSync(snapshotPath, destinationFor(id));
          // 확정된 파일이 존재하므로 임시 조각 정리 실패가 저장 실패로 바뀌지 않는다.
          try {
            discard();
          } catch {
            /* 다음 보관 주기에서 정리 */
          }
        },
        discard,
      };
    },
    discard,
  };
}
