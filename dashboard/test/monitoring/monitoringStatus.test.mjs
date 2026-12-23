import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeMonitoringStatus } from "../../src/features/seating/utils/monitoringStatus.ts";

test("연결되지 않았거나 모니터링 정보가 없으면 적절한 기본 상태를 반환한다", () => {
  assert.deepEqual(summarizeMonitoringStatus(false, null), {
    tone: "muted",
    label: "확인 불가",
    details: [],
  });
  assert.deepEqual(
    summarizeMonitoringStatus(true, {
      counts: { errors: 0 },
      receivedAt: "2026-12-23T04:00:00.000Z",
    }),
    {
      tone: "muted",
      label: "정보 없음",
      details: [],
    },
  );
});

test("수집·전송 문제가 없으면 정상 또는 진행 상태를 표시한다", () => {
  const normal = summarizeMonitoringStatus(true, {
    counts: { errors: 0 },
    monitoring: {
      collecting: false,
      pendingUploads: 0,
      collectionFailed: false,
      collectionPartial: false,
      droppedCaptures: 0,
      deliveryFailed: false,
      deliveryLossCount: 0,
      terminalCoverage: "integrated",
    },
    receivedAt: "2026-12-23T04:00:00.000Z",
  });
  assert.equal(normal.tone, "normal");
  assert.equal(normal.label, "정상");

  const active = summarizeMonitoringStatus(true, {
    counts: { errors: 0 },
    monitoring: {
      collecting: true,
      pendingUploads: 3,
      collectionFailed: false,
      deliveryFailed: false,
      terminalCoverage: "partial",
    },
    receivedAt: "2026-12-23T04:00:00.000Z",
  });
  assert.equal(active.tone, "normal");
  assert.equal(active.label, "터미널 일부 추적 · 수집 중 · 전송 대기 3건");
});

test("부분 수집·누락은 경고(warning), 수집·전송 실패와 유실은 오류(error)로 구분한다", () => {
  const warning = summarizeMonitoringStatus(true, {
    counts: { errors: 0 },
    monitoring: {
      collecting: false,
      pendingUploads: 1,
      collectionFailed: false,
      collectionPartial: true,
      droppedCaptures: 2,
      deliveryFailed: false,
      deliveryLossCount: 0,
      terminalCoverage: "integrated",
    },
    receivedAt: "2026-12-23T04:00:00.000Z",
  });
  assert.equal(warning.tone, "warning");
  assert.equal(warning.label, "수집 누락 2건 · 일부 수집");
  assert.deepEqual(warning.details, [
    "수집 누락 2건",
    "일부 수집",
    "전송 대기 1건",
  ]);

  const error = summarizeMonitoringStatus(true, {
    counts: { errors: 1 },
    monitoring: {
      collecting: false,
      pendingUploads: 4,
      collectionFailed: true,
      collectionPartial: true,
      droppedCaptures: 1,
      deliveryFailed: true,
      deliveryLossCount: 2,
      terminalCoverage: "none",
    },
    receivedAt: "2026-12-23T04:00:00.000Z",
  });
  assert.equal(error.tone, "error");
  assert.equal(error.label, "수집 실패 · 전송 실패 · 전송 유실 2건");
  assert.deepEqual(error.details, [
    "수집 실패",
    "전송 실패",
    "전송 유실 2건",
    "수집 누락 1건",
    "일부 수집",
    "터미널 미연동",
    "전송 대기 4건",
  ]);
});

test("복구된 과거 누락·유실 누적 건수는 현재 상태 톤을 오류/경고로 고착시키지 않는다", () => {
  const recovered = summarizeMonitoringStatus(true, {
    counts: { errors: 0 },
    monitoring: {
      collecting: false,
      pendingUploads: 0,
      collectionFailed: false,
      collectionPartial: false,
      droppedCaptures: 1,
      deliveryFailed: false,
      deliveryLossCount: 2,
      terminalCoverage: "integrated",
    },
    receivedAt: "2026-12-23T04:00:00.000Z",
  });
  assert.equal(recovered.tone, "normal");
  assert.equal(recovered.label, "정상");
  assert.deepEqual(recovered.details, [
    "과거 전송 유실 2건",
    "과거 수집 누락 1건",
  ]);
});
