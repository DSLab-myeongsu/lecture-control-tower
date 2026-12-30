import { performance } from "node:perf_hooks";
import { readdir, stat } from "node:fs/promises";

const bounds = [
  1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 30000, 60000,
  300000, 3600000,
];
export const percent = (numerator, denominator) =>
  denominator ? (100 * numerator) / denominator : 0;
export const mib = (bytes) => (bytes / 1048576).toFixed(2);

// 고정 크기 히스토그램으로 장시간 실행 시에도 응답 시간 표본이 누적되지 않는다.
export class Metrics {
  operations = new Map();
  errors = new Map();
  record(name, time, success, reason = "") {
    const data = this.operations.get(name) ?? {
      count: 0,
      success: 0,
      sum: 0,
      max: 0,
      buckets: Array(bounds.length + 1).fill(0),
    };
    data.count++;
    data.success += Number(success);
    data.sum += time;
    data.max = Math.max(data.max, time);
    const index = bounds.findIndex((bound) => time <= bound);
    data.buckets[index < 0 ? bounds.length : index]++;
    this.operations.set(name, data);
    if (!success) {
      const label = `${name}: ${reason}`;
      if (this.errors.has(label) || this.errors.size < 40)
        this.errors.set(label, (this.errors.get(label) ?? 0) + 1);
    }
  }
  async measure(name, operation) {
    const start = performance.now();
    try {
      const value = await operation();
      this.record(name, performance.now() - start, true);
      return value;
    } catch (error) {
      this.record(name, performance.now() - start, false, error.message);
      throw error;
    }
  }
  total() {
    return [...this.operations.entries()]
      .filter(([name]) => !name.startsWith("검증/"))
      .map(([, item]) => item)
      .reduce(
        (sum, item) => ({
          count: sum.count + item.count,
          success: sum.success + item.success,
        }),
        { count: 0, success: 0 },
      );
  }
  report(log) {
    for (const [name, item] of this.operations) {
      let count = 0;
      const p95Index = item.buckets.findIndex(
        (value) => (count += value) >= Math.ceil(item.count * 0.95),
      );
      log(
        `${name} · ${item.success}/${item.count} 성공 (${percent(item.success, item.count).toFixed(1)}%) · 평균 ${(item.sum / item.count).toFixed(1)}ms · P95 ≤ ${Math.min(bounds[p95Index] ?? Infinity, Math.ceil(item.max))}ms · 최대 ${item.max.toFixed(1)}ms`,
      );
    }
    for (const [reason, count] of this.errors)
      log(`실패 ${count}회 · ${reason}`);
  }
}

export async function directoryBytes(root) {
  let total = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = `${root}/${entry.name}`;
    try {
      if (entry.isDirectory()) total += await directoryBytes(path);
      else if (entry.isFile()) total += (await stat(path)).size;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return total;
}
