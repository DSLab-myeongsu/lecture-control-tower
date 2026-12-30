import test from "node:test";
import assert from "node:assert/strict";
import {
  createButtonLoadingManager,
  screenShareView,
  createDeferredRefresh,
  requestCapturePermission,
  createQuestionList,
  createPopupScrollReset,
  editorConsentNote,
  editorLinkView,
  renderSurveyConsents,
  setAttribute,
  setText,
} from "../../src/popupView.js";

class Element {
  children = [];
  attributes = new Map();
  writes = 0;
  scrollTop = 0;
  value = "";

  get firstChild() {
    return this.children[0];
  }
  get textContent() {
    return this.value;
  }
  set textContent(value) {
    this.writes++;
    this.value = value;
    this.children = [];
  }
  append(...children) {
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.writes++;
    this.children = children;
    this.value = "";
    this.scrollTop = 0;
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name, value) {
    this.writes++;
    this.attributes.set(name, value);
  }
}

test("unchanged status does not mutate live regions or attributes", () => {
  const status = new Element();
  setText(status, "연결됨");
  setText(status, "연결됨");
  setAttribute(status, "data-connected", "true");
  setAttribute(status, "data-connected", "true");
  assert.equal(status.writes, 2);
});

test("question refresh preserves nodes, scroll, and literal user text", () => {
  const list = new Element();
  const refresh = createQuestionList(
    { createElement: () => new Element() },
    list,
  );
  const question = {
    id: "1",
    kind: "professor",
    text: "<img onerror=alert(1)>",
  };
  refresh([question]);
  const original = list.children[0];
  assert.equal(original.children[1].textContent, question.text);
  list.scrollTop = 42;
  refresh([question]);
  assert.equal(list.writes, 1);
  refresh([{ ...question, answeredAt: "now", answer: "답변" }]);
  assert.equal(list.children[0], original);
  assert.equal(original.children[2].textContent, "답변 완료");
  assert.equal(original.children[3].textContent, "답변");
  refresh([question, { id: "2", kind: "question", text: "질문" }]);
  assert.equal(list.children[0], original);
  assert.equal(list.scrollTop, 42);
  refresh.reset();
  assert.equal(list.children.length, 0);
  refresh([question]);
  assert.notEqual(list.children[0], original);
  refresh([]);
  assert.equal(list.textContent, "보낸 질문이 없습니다.");
});

test("editor consent guidance matches outstanding consent items", () => {
  assert.match(
    editorConsentNote(false, false),
    /실습 정보 공유 동의가 필요하며, 외부 AI 분석 동의는 선택/,
  );
  assert.doesNotMatch(editorConsentNote(false, true), /외부 AI/);
  assert.match(editorConsentNote(true, false), /동의하지 않아도 VS Code 연동/);
  assert.equal(editorConsentNote(true, true), "");
});

test("survey displays only outstanding consents and preserves the next button", () => {
  const ids = [
    "survey-share-consent",
    "survey-ai-consent",
    "survey-capture-consent",
  ];
  const elements = Object.fromEntries(
    ids.map((id) => {
      const label = { hidden: false };
      return [id, { checked: true, closest: () => label }];
    }),
  );
  elements["survey-consents"] = { hidden: false };
  elements["survey-next"] = { hidden: false };
  const document = { getElementById: (id) => elements[id] };
  renderSurveyConsents(document, { workSharingAllowed: true }, false);
  assert.equal(elements[ids[0]].closest().hidden, true);
  assert.equal(elements[ids[0]].checked, false);
  assert.equal(elements[ids[1]].closest().hidden, false);
  assert.equal(elements[ids[1]].checked, true);
  assert.equal(elements["survey-consents"].hidden, false);
  renderSurveyConsents(
    document,
    { workSharingAllowed: true, aiAnalysisAllowed: true },
    true,
  );
  assert.equal(elements["survey-consents"].hidden, true);
  assert.equal(elements["survey-next"].hidden, false);
  renderSurveyConsents(document, undefined, undefined);
  assert.equal(elements["survey-consents"].hidden, false);
  assert.ok(ids.every((id) => !elements[id].closest().hidden));
});

test("seat connection and survey transitions reset scroll only once per screen", () => {
  let scrollTop = 300;
  const frames = [];
  const window = {
    requestAnimationFrame: (callback) => frames.push(callback),
    scrollTo: ({ top, left, behavior }) => {
      assert.equal(left, 0);
      assert.equal(behavior, "instant");
      scrollTop = top;
    },
  };
  const update = createPopupScrollReset(window);
  const flush = () => {
    for (const callback of frames.splice(0)) callback();
  };

  update({ connected: false });
  flush();
  assert.equal(scrollTop, 300);
  update({ connected: true, state: null });
  update({ connected: true, state: {} });
  flush();
  assert.equal(scrollTop, 0);

  scrollTop = 350;
  update({ connected: true, state: {} });
  update({ connected: true, state: null });
  update({ connected: true, state: {} });
  flush();
  assert.equal(scrollTop, 350);

  update({ connected: false });
  flush();
  assert.equal(scrollTop, 0);
  scrollTop = 150;
  update({ connected: true, surveyPending: true, state: {} });
  flush();
  assert.equal(scrollTop, 0);

  scrollTop = 420;
  update({ connected: true, surveyPending: true, state: {} });
  flush();
  assert.equal(scrollTop, 420);
  update({ connected: true, state: {} });
  flush();
  assert.equal(scrollTop, 0);
});

test("auto reconnect hides manual launch and consent prompts until the server stops preserving the token", () => {
  for (const aiAnalysisAllowed of [true, false]) {
    const consent = { workSharingAllowed: true, aiAnalysisAllowed };
    const pending = editorLinkView(
      { editorReconnectPending: true, editorPreviouslyConnected: true },
      true,
      consent,
    );
    assert.equal(pending.status, "VS Code 재연결 시도 중");
    assert.equal(pending.showTicket, false);
    assert.equal(pending.showConsent, false);
    const stopped = editorLinkView(
      { editorReconnectPending: false, editorPreviouslyConnected: true },
      true,
      consent,
    );
    assert.equal(stopped.status, "미연동");
    assert.equal(stopped.showTicket || stopped.showConsent, true);
  }
});

test("button loading manager shows loading state, blocks duplicate clicks, and resets on success or failure", async () => {
  const manager = createButtonLoadingManager();
  const button = new Element();
  button.disabled = false;

  let resolveFirst;
  let calls = 0;
  const firstRun = manager.run(button, () => {
    calls++;
    return new Promise((resolve) => {
      resolveFirst = resolve;
    });
  });

  assert.equal(manager.isLoading(button), true);
  assert.equal(button.disabled, true);
  assert.equal(button.getAttribute("data-loading"), "true");
  assert.equal(button.getAttribute("aria-busy"), "true");

  // 진행 중 동일 버튼 중복 클릭은 무시한다.
  const duplicate = await manager.run(button, () => {
    calls++;
    return "duplicate";
  });
  assert.equal(duplicate, undefined);
  assert.equal(calls, 1);

  resolveFirst("done");
  assert.equal(await firstRun, "done");
  assert.equal(manager.isLoading(button), false);
  assert.equal(button.disabled, false);
  assert.equal(button.getAttribute("data-loading"), "false");
  assert.equal(button.getAttribute("aria-busy"), "false");

  // 실패 시에도 로딩 표시와 비활성화 상태를 해제한다.
  await assert.rejects(
    manager.run(button, async () => {
      assert.equal(button.getAttribute("data-loading"), "true");
      assert.equal(button.disabled, true);
      throw new Error("boom");
    }),
    /boom/,
  );
  assert.equal(manager.isLoading(button), false);
  assert.equal(button.disabled, false);
  assert.equal(button.getAttribute("data-loading"), "false");
  assert.equal(button.getAttribute("aria-busy"), "false");
});

test("capture permission guidance stays visible until the native request settles", async () => {
  for (const granted of [true, false]) {
    const notice = { hidden: true };
    let settle;
    const permissions = {
      request(options) {
        assert.deepEqual(options, { origins: ["<all_urls>"] });
        assert.equal(notice.hidden, false);
        return new Promise((resolve) => {
          settle = resolve;
        });
      },
    };
    const result = requestCapturePermission(permissions, notice);
    // Chrome must be called synchronously during the original user gesture.
    assert.equal(typeof settle, "function");
    assert.equal(notice.hidden, false);
    settle(granted);
    assert.equal(await result, granted);
    assert.equal(notice.hidden, true);
  }
});

test("capture permission guidance is also hidden when Chrome rejects the request", async () => {
  const notice = { hidden: true };
  const permissions = {
    request() {
      assert.equal(notice.hidden, false);
      throw new Error("permission request failed");
    },
  };
  await assert.rejects(
    requestCapturePermission(permissions, notice),
    /permission request failed/,
  );
  assert.equal(notice.hidden, true);
});

test("online students do not see the help capture consent item in pre-survey", () => {
  const ids = [
    "survey-share-consent",
    "survey-ai-consent",
    "survey-capture-consent",
  ];
  const elements = Object.fromEntries(
    ids.map((id) => {
      const label = { hidden: false };
      return [id, { checked: true, closest: () => label }];
    }),
  );
  elements["survey-consents"] = { hidden: false };
  const document = { getElementById: (id) => elements[id] };

  renderSurveyConsents(document, undefined, false, true);
  assert.equal(elements["survey-share-consent"].closest().hidden, false);
  assert.equal(elements["survey-ai-consent"].closest().hidden, false);
  assert.equal(elements["survey-capture-consent"].closest().hidden, true);
  assert.equal(elements["survey-capture-consent"].checked, false);
  assert.equal(elements["survey-consents"].hidden, false);

  renderSurveyConsents(
    document,
    { workSharingAllowed: true, aiAnalysisAllowed: true },
    false,
    true,
  );
  assert.equal(elements["survey-consents"].hidden, true);
});

test("capture permission callback notifies visibility synchronously and hides after settle or rejection", async () => {
  for (const outcome of [true, false, "reject"]) {
    const events = [];
    let settle;
    let rejectRequest;
    const permissions = {
      request(options) {
        assert.deepEqual(options, { origins: ["<all_urls>"] });
        assert.deepEqual(events, [true]);
        return new Promise((resolve, reject) => {
          settle = resolve;
          rejectRequest = reject;
        });
      },
    };
    const pending = requestCapturePermission(permissions, null, (visible) =>
      events.push(visible),
    );
    assert.deepEqual(events, [true]);
    if (outcome === "reject") {
      rejectRequest(new Error("denied"));
      await assert.rejects(pending, /denied/);
    } else {
      settle(outcome);
      assert.equal(await pending, outcome);
    }
    assert.deepEqual(events, [true, false]);
  }
});

test("screen share view shows preparation loading, then only cancel for an active share", () => {
  const waiting = screenShareView("student_pending");
  assert.equal(waiting.startText, "화면 공유 요청 취소");
  assert.equal(waiting.showCancel, false);

  const accepted = screenShareView("accepted");
  assert.equal(accepted.startText, "화면 선택 및 공유 시작");
  assert.equal(accepted.showCancel, true);
  assert.equal(accepted.preparing, false);

  const preparing = screenShareView("accepted", true);
  assert.equal(preparing.preparing, true);
  assert.equal(preparing.showCancel, true);

  const active = screenShareView("active", true);
  assert.equal(active.showStart, false);
  assert.equal(active.showCancel, true);
  assert.equal(active.preparing, false);
  assert.equal(active.status, "");

  const cancelled = screenShareView("cancelled", true);
  assert.equal(cancelled.showStart, true);
  assert.equal(cancelled.showCancel, false);
  assert.equal(cancelled.preparing, false);
});

test("state update notifications received during actions or refreshes are coalesced and not lost", () => {
  let busy = true;
  let refreshCount = 0;
  const refresh = createDeferredRefresh(
    () => busy,
    () => {
      refreshCount++;
      busy = true;
    },
  );
  refresh.request();
  refresh.request();
  assert.equal(refreshCount, 0);
  busy = false;
  refresh.flush();
  assert.equal(refreshCount, 1);
  refresh.request();
  busy = false;
  refresh.flush();
  assert.equal(refreshCount, 2);
  busy = false;
  refresh.flush();
  assert.equal(refreshCount, 2);
});
