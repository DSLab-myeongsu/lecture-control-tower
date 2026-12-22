function compress(source, width, height) {
  const canvas = document.createElement("canvas");
  const ratio = Math.min(1, 2048 / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.88);
}

function mountWidget(root, mode, name, host, hasSurvey = false) {
  const get = (selector) => root.querySelector(selector);

  const online = mode === "online";
  const request = async (action, data = {}, requestId = null) => {
    const result = await host.send(action, data, requestId);
    if (result.status !== 200)
      throw Object.assign(new Error(result.data.error), {
        status: result.status,
      });
    return result.data;
  };
  const callItem = (r) => ({
    kind: "call",
    id: r.id,
    created: r.requestedAt,
    attached: r.attached,
    status:
      r.status === "cancelled"
        ? "cancelled"
        : r.status === "completed"
          ? "done"
          : "waiting",
  });
  const questionItem = (q) => ({
    kind: q.kind || "question",
    id: q.id,
    created: q.askedAt,
    attached: q.attached,
    note: q.text,
    anonymous: q.anonymous,
    answer: q.answer,
    status: q.cancelled ? "cancelled" : q.answeredAt ? "done" : "waiting",
  });
  get("#call").hidden = online;
  if (online)
    get("#helpTitle").textContent = "질문을 보내면 조교가 답변해 드려요.";

  const view = root.ownerDocument.defaultView;
  const levels = root.querySelectorAll("[data-level]");
  const error = get(".error");
  const notice = get("#notice");
  const note = get("#note");
  const dialog = get(".zoom");
  const drafts = { question: "", professor: "" };
  const titles = {
    call: "조교 호출",
    types: "질문하기",
    question: "실습 관련 질문",
    professor: "교수님께 질문",
    history: "내 질문 및 답변",
  };
  let active = "home",
    items = [],
    attachment = "",
    level;
  let disposed = false,
    busy = false,
    revision = 0,
    historyVersion;
  let timer, toastTimer, exitTimer, retry;
  let captureReady = false,
    imageCall = null;
  let surveyPromptVisible = hasSurvey;
  const surveyPrompt = get("#surveyPrompt");
  const openSurvey = () =>
    perform(async () => {
      get("#surveyError").textContent = "";
      const result = await host.open_survey();
      if (!result.ok) {
        if (surveyPromptVisible) {
          get("#surveyError").textContent = result.error;
          return;
        }
        throw Error(result.error);
      }
      surveyPromptVisible = false;
      surveyPrompt.hidden = true;
      await expand(false);
    });
  get("#survey").hidden = !hasSurvey;
  get("#survey").onclick = get("#surveyNow").onclick = openSurvey;
  get("#surveyLater").onclick = () => {
    surveyPromptVisible = false;
    surveyPrompt.hidden = true;
    get(online ? "#question" : "#call").focus();
  };
  surveyPrompt.hidden = !surveyPromptVisible;
  get("#stopShare").onclick = () =>
    perform(async () => {
      await request("floating/sharing", { share: false, ai: false });
      captureReady = false;
      get("#editorState").textContent = "VS Code 공유 꺼짐";
      get("#stopShare").hidden = true;
      toast("공유를 중단했어요. 다시 공유하려면 재입장해 주세요.");
    });
  const read = new Set();
  const captureLabel = host.capture ? "전체 화면 캡처" : "화면 캡처";
  get(".person").textContent = name;
  get("#capture span").textContent = captureLabel;

  function stop() {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    clearTimeout(toastTimer);
    clearInterval(exitTimer);
  }
  function close() {
    stop();
    host.close();
  }
  async function expand(expanded) {
    try {
      await host.layout(expanded, false);
    } catch {
      /* manual browser resizing is still possible */
    }
    root.classList.toggle("compact", !expanded);
    get("#bubble").hidden = expanded;
    get(".panel").hidden = !expanded;
    if (expanded) render();
    if (!expanded) get("#bubble").focus({ preventScroll: true });
  }
  const bubble = get("#bubble");
  let moved = false,
    x,
    y;
  bubble.onpointerdown = (e) => {
    moved = false;
    x = e.screenX;
    y = e.screenY;
    bubble.setPointerCapture(e.pointerId);
  };
  bubble.onpointermove = (e) => {
    if (!bubble.hasPointerCapture(e.pointerId)) return;
    if (Math.hypot(e.screenX - x, e.screenY - y) > 4) moved = true;
    if (moved) host.move(e.screenX - x, e.screenY - y);
    if (moved) {
      x = e.screenX;
      y = e.screenY;
    }
  };
  bubble.onclick = (e) => {
    if (!moved || e.detail === 0) expand(true);
  };
  get("#fold").onclick = () => expand(false);
  get("#quit").onclick = get("#finish").onclick = close;
  get("#back").onclick = () => show(active in drafts ? "types" : "home");
  get("#question").onclick = () => show("types");
  get("#practice").onclick = () => show("question");
  get("#professor").onclick = () => show("professor");
  get("#history").onclick = () => show("history");
  const hasCall = () =>
    items.some((i) => i.kind === "call" && i.status === "waiting");
  function suggestHelp(suggest) {
    if (online) return;
    get("#helpTitle").textContent = suggest
      ? "조교의 도움이 필요하신가요?"
      : "도움이 필요하신가요?";
    get("#dismissHelp").hidden = !suggest;
    get("#call").textContent = suggest ? "조교 호출하기" : "조교 호출";
  }
  get("#dismissHelp").onclick = () => suggestHelp(false);

  function toast(message) {
    clearTimeout(toastTimer);
    notice.textContent = message;
    toastTimer = setTimeout(() => {
      notice.textContent = "";
    }, 3200);
  }
  function setAttachment(image) {
    attachment = image;
    const calling = active === "call";
    get("#callIntro").hidden = !calling || !!image;
    get(".attach").classList.toggle("call-preview", calling && !!image);
    get("#confirmCall").textContent = image
      ? imageCall
        ? "화면 보내기"
        : "화면과 함께 호출하기"
      : imageCall
        ? "괜찮아요"
        : "화면 없이 호출하기";
    get("#confirmCall").className = image ? "primary" : "secondary";
    get("#captureHint").textContent = image
      ? "보내기 전에 개인정보가 없는지 확인해 주세요."
      : calling
        ? imageCall
          ? "화면 첨부는 선택 사항이에요."
          : "화면 없이도 바로 호출할 수 있어요."
        : "필요하면 이 실습 질문에 화면을 첨부하세요.";
    get("#preview").hidden = get("#remove").hidden = !image;
    get("#capture span").textContent = image ? "다시 캡처" : captureLabel;
    for (const img of root.querySelectorAll("img")) {
      if (image) img.src = image;
      else img.removeAttribute("src");
    }
  }
  get("#preview").onclick = () => dialog.showModal();
  get(".zoom button").onclick = () => dialog.close();
  get("#remove").onclick = () => {
    setAttachment("");
    toast("첨부를 삭제했어요.");
  };

  function show(screen) {
    if (active in drafts) drafts[active] = note.value;
    if (active === "home") suggestHelp(false);
    active = screen;
    if (screen !== "call") imageCall = null;
    // A capture belongs to one request and must never carry over to another.
    if (attachment) retry = undefined;
    setAttachment("");
    if (screen === "call" && !imageCall) get("#callIntro").hidden = true;
    notice.textContent = error.textContent = "";
    get("#pulse").hidden = get("#actions").hidden = screen !== "home";
    surveyPrompt.hidden = screen !== "home" || !surveyPromptVisible;
    get("#subhead").hidden = !titles[screen];
    get("#subhead strong").textContent = titles[screen] || "";
    get("#types").hidden = screen !== "types";
    get("#compose").hidden = !(screen in drafts);
    get("#records").hidden = screen !== "history";
    get("#privacy").hidden = screen !== "professor";
    get(".attach").hidden = get("#captureHint").hidden = ![
      "call",
      "question",
    ].includes(screen);
    get("#confirmCall").hidden = screen !== "call";
    get("#ended").hidden = screen !== "ended";
    if (screen in drafts) {
      note.value = drafts[screen];
      note.focus();
    }
    get(".panel").scrollTop = 0;
    render();
  }

  function renderHistory() {
    const rows = items.filter((i) => i.status !== "cancelled").reverse();
    const version = JSON.stringify(rows);
    if (historyVersion === version) return;
    historyVersion = version;
    const container = get("#records");
    container.replaceChildren();
    if (!rows.length)
      container.textContent = "아직 보낸 질문이나 호출이 없어요.";
    for (const item of rows) {
      const entry = view.document.createElement("section");
      const add = (tag, text) => {
        const el = view.document.createElement(tag);
        el.textContent = text;
        entry.append(el);
        return el;
      };
      const time = new Date(item.created).toLocaleTimeString("ko-KR", {
        hour: "2-digit",
        minute: "2-digit",
      });
      add(
        "strong",
        (titles[item.kind] || "조교 호출") +
          (item.anonymous ? " · 익명" : "") +
          "  ·  " +
          time,
      );
      if (item.note) add("p", item.note);
      if (item.attached) add("small", "화면 첨부됨");
      if (item.status === "done") {
        add("p", item.answer || "지원이 완료됐어요.").className = "answer";
      } else {
        const cancel = add(
          "button",
          item.kind === "call" ? "호출 취소" : "질문 취소",
        );
        cancel.onclick = () =>
          perform(async () => {
            await request(
              item.kind === "call" ? "help-cancel" : "floating/cancel",
              { id: item.id },
            );
            upsert({ ...item, status: "cancelled" });
            toast("취소했어요.");
          });
      }
      container.append(entry);
    }
  }

  function render() {
    for (const button of levels)
      button.setAttribute("aria-pressed", button.dataset.level === level);
    const done = items.filter((i) => i.status === "done");
    if (active === "history" && !get(".panel").hidden) {
      for (const i of done) read.add(i.id);
    }
    const count = done.filter((i) => !read.has(i.id)).length;
    get("#badge").textContent = count ? String(count) : "";
    get("#bubble").classList.toggle("unread", count > 0);
    if (active === "history") renderHistory();
  }
  function upsert(result) {
    const index = items.findIndex((i) => i.id === result.id);
    if (index < 0) items.push(result);
    else items[index] = result;
    render();
  }

  async function endLecture() {
    if (active === "ended" || disposed) return;
    clearTimeout(timer);
    if (dialog.open) dialog.close();
    root.classList.remove("offline");
    get("#fold").hidden = true;
    show("ended");
    await expand(true);
    let seconds = 10;
    const tick = () => {
      get("#countdown").textContent = seconds + "초 뒤 자동으로 닫혀요.";
    };
    tick();
    exitTimer = setInterval(() => {
      if (--seconds <= 0) close();
      else tick();
    }, 1000);
  }

  async function perform(task) {
    if (busy || disposed || active === "ended") return;
    busy = true;
    revision++;
    notice.textContent = error.textContent = "";
    const buttons = root.querySelectorAll(
      ".content button:not(#finish), .content textarea, .content input",
    );
    buttons.forEach((b) => (b.disabled = true));
    try {
      await task();
    } catch (e) {
      if (e.status === 410) await endLecture();
      else
        error.textContent =
          e.message || "전송하지 못했어요. 다시 시도해 주세요.";
    } finally {
      busy = false;
      buttons.forEach((b) => (b.disabled = false));
    }
  }

  get("#capture").onclick = () =>
    perform(async () => {
      try {
        let image;
        {
          const url = await host.capture();
          if (!url) return;
          const frame = new Image();
          frame.src = url;
          await frame.decode();
          image = compress(frame, frame.naturalWidth, frame.naturalHeight);
        }
        setAttachment(image);
        if (active === "question") toast("이 질문에만 화면을 첨부했어요.");
      } catch (e) {
        error.textContent =
          e.name === "NotAllowedError"
            ? "화면 선택이 취소됐어요."
            : "화면을 가져오지 못했어요.";
      }
    });
  for (const button of levels) {
    button.onclick = () =>
      perform(async () => {
        const signal = await request("floating/signal", {
          level: button.dataset.level,
        });
        level = signal.level;
        render();
        suggestHelp(level === "red" && !hasCall());
        toast("수업 피드백을 보냈어요.");
      });
  }

  function send(kind) {
    return perform(async () => {
      if (kind === "call" && hasCall()) {
        show("home");
        toast("이미 호출했어요. 내 질문 및 답변에서 취소할 수 있어요.");
        return;
      }
      const professor = kind === "professor";
      const anonymous = professor && get("#anonymous").checked;
      const payload =
        kind === "call"
          ? {}
          : {
              kind,
              text: note.value.trim(),
              anonymous,
              ...(professor ? {} : { image: attachment }),
            };
      const signature = JSON.stringify(payload);
      if (retry?.signature !== signature)
        retry = { id: await host.request_id(), signature };
      const data = await request(
        kind === "call" ? "help-request" : "floating/question",
        payload,
        retry.id,
      );
      const result =
        kind === "call" ? callItem(data.request) : questionItem(data.question);
      // The seat must appear in the queue even if the image upload fails.
      let imageFailed = false;
      if (kind === "call" && attachment && !result.attached) {
        try {
          await request("floating/help-image", {
            id: result.id,
            image: attachment,
          });
          result.attached = true;
        } catch {
          imageFailed = true;
        }
      }
      retry = undefined;
      if (kind !== "call") note.value = "";
      get("#anonymous").checked = false;
      upsert(result);
      if (
        kind === "call" &&
        !attachment &&
        !result.attached &&
        !data.request.floatingCapture
      ) {
        imageCall = result.id;
        show("call");
        return;
      }
      show("home");
      if (imageFailed) {
        error.textContent = "호출은 접수됐어요. 화면은 전송하지 못했어요.";
        return;
      }
      toast(
        kind === "call"
          ? data.request.floatingCapture
            ? "호출 접수 · VS Code 자료 요청"
            : "조교를 호출했어요."
          : professor
            ? "교수님께 질문을 보냈어요."
            : "실습 질문을 보냈어요.",
      );
    });
  }
  get("#call").onclick = () => {
    if (hasCall())
      return toast("이미 호출했어요. 내 질문 및 답변에서 취소할 수 있어요.");
    return send("call");
  };
  get("#callImage").onclick = () => {
    imageCall =
      items.find((i) => i.kind === "call" && i.status === "waiting")?.id ||
      null;
    show("call");
    get("#capture").click();
  };
  get("#confirmCall").onclick = () => {
    if (!imageCall) return send("call");
    if (!attachment) return show("home");
    return perform(async () => {
      await request("floating/help-image", {
        id: imageCall,
        image: attachment,
      });
      show("home");
      toast("화면을 첨부했어요.");
    });
  };
  get("#compose").onsubmit = (event) => {
    event.preventDefault();
    if (!note.value.trim()) {
      error.textContent = "질문을 입력해 주세요.";
      return;
    }
    send(active);
  };

  async function poll() {
    const start = revision;
    if (!busy) {
      try {
        const state = await request("floating/state");
        if (start === revision && !disposed) {
          items = [
            ...state.calls.map(callItem),
            ...state.questions.map(questionItem),
          ].sort((a, b) => a.created.localeCompare(b.created));
          level = state.signal;
          const editor = get("#editorState");
          editor.classList.toggle("linked", state.editorConnected);
          captureReady = !online && state.helpCaptureReady === true;
          get("#callImage").hidden = online;
          get("#stopShare").hidden = !state.sharing;
          editor.textContent = captureReady
            ? "✓ VS Code 연결됨 · 호출 시 실습 정보 공유"
            : state.editorConnected
              ? online
                ? "✓ VS Code 연결됨"
                : "VS Code 연결됨 · 신뢰한 실습 폴더를 열어주세요"
              : state.sharing
                ? "VS Code 대기 · 신뢰한 실습 폴더를 열어주세요"
                : "VS Code 공유 꺼짐";

          root.classList.remove("offline");
          render();
        }
      } catch (e) {
        if (e.status === 410) return endLecture();
        root.classList.add("offline");
      }
    }
    if (!disposed && active !== "ended") timer = setTimeout(poll, 2300);
  }
  poll();
  return stop;
}

async function ready() {
  const api = window.pywebview.api;
  const form = document.querySelector("#start");
  document.querySelector("#exit").onclick = () => api.close();
  const work = form.querySelector("#shareWork"),
    ai = form.querySelector("#shareAi");
  work.onchange = () => {
    ai.disabled = !work.checked;
    if (!work.checked) ai.checked = false;
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const hint = document.querySelector("#hint");
    const mode = form.elements.mode.value;
    const button = form.querySelector("button");
    if (button.disabled) return;
    button.disabled = true;
    hint.textContent = "서버에 연결하고 있어요…";
    hint.className = "";
    try {
      const response = await api.connect(
        Number(document.querySelector("#seat").value),
        mode,
        document.querySelector("#code").value,
        work.checked,
        ai.checked,
      );
      if (response.status !== 200) {
        hint.textContent =
          response.status === 400
            ? "배치도에 있는 좌석 번호를 입력하세요."
            : response.data.error;
        hint.className = "bad";
        return;
      }
      const root = document.querySelector("#helper").content.firstElementChild;
      document.body.className = "floating desktop";
      document.body.replaceChildren(root);
      const hasSurvey = response.data.surveyAvailable === true;
      if (hasSurvey) {
        root.classList.remove("compact");
        root.querySelector("#bubble").hidden = true;
        root.querySelector(".panel").hidden = false;
      }
      mountWidget(
        root,
        mode,
        (mode === "online" ? "온라인 " : "현장 ") + response.data.seat + "번",
        api,
        hasSurvey,
      );
      await api.layout(hasSurvey, true);
    } catch {
      hint.textContent = "연결할 수 없어요. 서버를 확인해 주세요.";
      hint.className = "bad";
    } finally {
      button.disabled = false;
    }
  };
  await api.join();
  document.querySelector("#seat").focus();
}
if (window.pywebview?.api) ready();
else window.addEventListener("pywebviewready", ready, { once: true });
