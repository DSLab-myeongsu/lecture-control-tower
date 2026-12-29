import test from "node:test";
import assert from "node:assert/strict";
import {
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
