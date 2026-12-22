import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement, isValidElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

// 실제 TSX 컴포넌트를 브라우저 없이 렌더링할 수 있도록 소스 모듈을 변환한다.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      for (const extension of [".tsx", ".ts"]) {
        const candidate = new URL(specifier + extension, context.parentURL);
        if (existsSync(fileURLToPath(candidate)))
          return nextResolve(candidate.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css"))
      return { format: "module", source: "", shortCircuit: true };
    if (url.endsWith(".tsx")) {
      return {
        format: "module",
        source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
          compilerOptions: {
            target: ts.ScriptTarget.ES2023,
            module: ts.ModuleKind.ESNext,
            jsx: ts.JsxEmit.ReactJSX,
          },
        }).outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
const { default: SeatDetailPanel } =
  await import("../../src/features/seating/components/SeatDetailPanel.tsx");
const { default: ScreenSharePanel } =
  await import("../../src/features/seating/components/ScreenSharePanel.tsx");
const { default: StudentWorkPanel } =
  await import("../../src/features/studentWork/components/StudentWorkPanel.tsx");
hooks.deregister();

const onlineSeat = { id: "online-1", label: "온라인 1", seatNumber: 1 };
const studentStatus = { sessionId: "session-1", isConnected: true };

function getPanelElements(overrides = {}) {
  let panels;
  function InspectSeatDetail() {
    const detail = SeatDetailPanel({
      seat: onlineSeat,
      studentStatus,
      viewingEnabled: true,
      connectionStatus: "connected",
      onClose() {},
      onOpenHelpRequests() {},
      ...overrides,
    });
    // 실제 형제 JSX 요소의 key를 확인하고 하위 통신 효과는 실행하지 않는다.
    panels = detail.props.children
      .filter(isValidElement)
      .filter((element) =>
        [ScreenSharePanel, StudentWorkPanel].includes(element.type),
      );
    return null;
  }
  renderToStaticMarkup(createElement(InspectSeatDetail));
  return panels;
}

test("online seat screen sharing and monitoring use different sibling keys", () => {
  const panels = getPanelElements();
  assert.equal(panels.length, 2);
  assert.notEqual(panels[0].key, panels[1].key);
});

test("screen share visibility changes without changing the monitoring key", () => {
  const [screenShare, work] = getPanelElements();
  for (const requestState of ["student_pending", "accepted", null]) {
    const [updatedShare, updatedWork] = getPanelElements({
      studentStatus: {
        ...studentStatus,
        screenShareRequestState: requestState,
      },
    });
    assert.equal(updatedShare.key, screenShare.key);
    assert.equal(updatedWork.key, work.key);
  }
  const recoveringPanels = getPanelElements({
    studentStatus: { ...studentStatus, isConnected: false, isRecovering: true },
  });
  assert.equal(recoveringPanels.length, 1);
  assert.equal(recoveringPanels[0].type, StudentWorkPanel);
  assert.equal(recoveringPanels[0].key, work.key);
  assert.equal(getPanelElements()[0].key, screenShare.key);
  assert.equal(getPanelElements({ viewingEnabled: false }).length, 0);
});

test("new student sessions have fresh keys for both panels", () => {
  const initialPanels = getPanelElements();
  const nextPanels = getPanelElements({
    studentStatus: { ...studentStatus, sessionId: "session-2" },
  });
  assert.notEqual(initialPanels[0].key, nextPanels[0].key);
  assert.notEqual(initialPanels[1].key, nextPanels[1].key);
  assert.notEqual(nextPanels[0].key, nextPanels[1].key);
});
