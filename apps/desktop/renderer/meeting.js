"use strict";
/*
 * 회의: 녹음, 대화창의 회의 카드, 회의록 목록과 상세 화면.
 * 받아쓴 글은 말이 멈출 때마다 올라오고(확정), 말하는 중인 것은 흐린 임시 글로 먼저 보인다.
 * renderer.js 의 $, toast, showPage, shown, serialized, openConversation 을 함께 쓴다.
 */
(() => {
  const api = window.drco;
  const views = new Map(); // 회의 id → 마지막 상태
  const cards = new Map(); // 회의 id → 대화창의 카드
  let rec = null; // 지금 녹음 중인 것 { id, streams, taps, level, heardAt }
  let starting = false;
  let page = null; // 상세 화면에 띄운 회의 { id, tab, saved(저장한 메모), lines, had }
  let saveTimer = 0;
  let wordsTimer = 0;
  let sound = null; // 다시 듣는 중 { ctx, line }

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
  const btn = (text, cls, fn) => { const b = el("button", cls, text); b.type = "button"; b.addEventListener("click", fn); return b; };
  const clock = (ms) => { const s = Math.floor(ms / 1000), p = (n) => String(n).padStart(2, "0"); return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`; };
  const when = (iso) => new Date(iso).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" });
  const errText = (e) => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
  const STATE = { recording: "녹음 중", transcribing: "받아쓰는 중", writing: "요약 중", done: "완료", error: "실패" };
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const useSys = () => localStorage.getItem("mt-sys") !== "0";
  const keepSys = (on) => localStorage.setItem("mt-sys", on ? "1" : "0");

  // ── 받아쓴 글: 늘어난 줄만 그리고, 새 글은 타자 치듯 보여 준다 ──
  const nearEnd = (box) => box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  /** 이미 보이는 앞부분은 두고 나머지를 친다 */
  function type(span, text, animate) {
    clearTimeout(span.typing);
    if (!animate || calm.matches || document.hidden) { span.textContent = text; return; }
    const cur = span.textContent;
    let n = 0;
    while (n < cur.length && n < text.length && cur[n] === text[n]) n++;
    const step = Math.max(1, Math.ceil((text.length - n) / 10));
    const box = span.closest(".mlines");
    const next = () => {
      const stick = box && nearEnd(box);
      n = Math.min(text.length, n + step);
      span.textContent = text.slice(0, n);
      if (stick) box.scrollTop = box.scrollHeight; // 위로 올려 읽는 중이면 끌어내리지 않는다
      if (n < text.length) span.typing = setTimeout(next, 16);
    };
    next();
  }
  function syncLines(box, list, partial, two) {
    const animate = box.dataset.drawn === "1"; // 처음 그릴 때 이미 있던 글은 다시 치지 않는다
    box.dataset.drawn = "1";
    const stick = nearEnd(box);
    const old = new Map([...box.children].map((e) => [e.dataset.k, e]));
    // 확정된 줄은 보이던 임시 글에 이어서 친다
    const typed = new Map([...box.querySelectorAll(".partial")].map((e) => [e.dataset.k.slice(2), e.lastChild.textContent]));
    const want = [...list.map((s) => ({ s, k: `${s.t0}-${s.me}` })), ...partial.map((s) => ({ s, k: `p-${s.me}`, temp: true }))];
    want.forEach(({ s, k, temp }, i) => {
      let e = old.get(k);
      const fresh = !e;
      if (fresh) {
        e = el("div", temp ? "mline partial" : "mline");
        if (box.id === "md-lines") e.tabIndex = 0;
        e.dataset.k = k;
        e.append(el("span", "mt0", clock(s.t0)), el("span", "mtext"));
      }
      old.delete(k);
      e.dataset.t1 = String(s.t1);
      e.dataset.me = s.me ? "1" : "0";
      if (two && !e.querySelector("b")) e.insertBefore(el("b", s.me ? "me" : "them", s.me ? "나" : "상대방"), e.lastChild);
      if (box.children[i] !== e) box.insertBefore(e, box.children[i] ?? null);
      const span = e.lastChild;
      if (span.dataset.text === s.text) return;
      if (fresh && !temp && typed.has(String(s.me))) { span.textContent = typed.get(String(s.me)); typed.delete(String(s.me)); }
      span.dataset.text = s.text;
      type(span, s.text, animate);
    });
    for (const e of old.values()) e.remove();
    if (stick) box.scrollTop = box.scrollHeight;
  }
  /** 통째로 한 번에 그리는 목록(대화창의 "받아쓴 글 보기") */
  function fullLines(list, two) {
    const w = el("div", "mlines");
    syncLines(w, list, [], two);
    return w;
  }

  // ── 대화창의 시작 카드 ──
  async function openStart() {
    if (rec) { const c = views.get(rec.id).convId; if (c) await openConversation(c); else await openMeeting(rec.id); return; }
    if (!currentConv) await startConversation();
    showPage("chat");
    document.getElementById("mt-start")?.remove();
    $("empty")?.remove();
    const box = el("div", "msg assistant mcard");
    box.id = "mt-start";
    $("messages").appendChild(box);
    await drawStart(box);
    $("messages").scrollTop = $("messages").scrollHeight;
  }
  async function drawStart(box) {
    void api.meetingPrepare();
    box.textContent = "";
    box.append(el("div", "mt", "회의를 녹음하고 회의록을 써 드릴게요"));
    box.append(el("div", "muted", "녹음과 받아쓰기는 이 PC 안에서 합니다. 요약할 때만 받아쓴 글과 메모가 Claude 로 갑니다. 녹음 소리는 7일 뒤 지웁니다."));
    const l = el("label", "mopt");
    const cb = el("input"); cb.type = "checkbox"; cb.checked = useSys(); cb.id = "mt-sys";
    cb.addEventListener("change", () => keepSys(cb.checked));
    l.append(cb, el("span", "", "컴퓨터 소리도 함께 녹음 (화상회의 상대방 목소리)"));
    box.append(l, el("div", "mnote", "참석자에게 녹음한다고 먼저 알려 주세요. 내가 참여하지 않는 대화는 녹음하면 안 됩니다."));
    const msg = el("div", "msg-err");
    const go = btn("● 녹음 시작", "primary rec", async () => {
      go.disabled = true;
      msg.textContent = "";
      try { await begin(currentConv, cb.checked); box.remove(); } catch (e) { msg.textContent = errText(e); go.disabled = false; }
    });
    go.id = "mt-go";
    const row = el("div", "row");
    row.append(go, btn("취소", "ghost", () => box.remove()));
    box.append(row, msg);
  }

  // ── 녹음 ──
  /** convId 가 비어 있으면 회의 화면에서 시작한 회의 */
  async function begin(convId, withSys) {
    if (starting || rec) return;
    starting = true;
    try {
      await api.meetingArm();
      const streams = [];
      let mic;
      try { mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
      catch (e) { throw new Error(e.name === "NotFoundError" ? "마이크를 찾지 못했습니다. 마이크를 연결한 뒤 다시 눌러 주세요." : `마이크를 쓸 수 없습니다. Windows 설정 → 개인 정보 → 마이크에서 데스크톱 앱 허용을 확인해 주세요. (${e.name})`); }
      streams.push(["mic", mic]);
      if (withSys) {
        try {
          const s = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
          for (const v of s.getVideoTracks()) { v.stop(); s.removeTrack(v); } // 화면은 쓰지 않는다
          if (s.getAudioTracks().length) streams.push(["sys", s]);
          else throw new Error("no audio");
        } catch { toast("컴퓨터 소리는 녹음하지 못해 마이크만 녹음합니다."); }
      }
      const taps = [];
      let v;
      try {
        v = await api.meetingStart(convId);
        views.set(v.id, v);
        rec = { id: v.id, streams, taps, level: 0, heardAt: Date.now() };
        for (const [name, s] of streams) {
          taps.push(captureAudio(s, (pcm) => {
            if (!rec || rec.id !== v.id) return;
            const a = new Int16Array(pcm);
            let peak = 0;
            for (let i = 0; i < a.length; i += 8) peak = Math.max(peak, Math.abs(a[i]));
            rec.level = peak / 32768;
            if (peak > 300) rec.heardAt = Date.now();
            api.meetingPcm(v.id, name, pcm).catch(() => {});
          }));
          // 장치가 빠지면 거기까지로 끝낸다
          for (const t of s.getAudioTracks()) t.addEventListener("ended", () => { if (rec && rec.id === v.id && name === "mic") { toast("마이크 연결이 끊겨 녹음을 마쳤습니다."); void end(); } });
        }
      } catch (e) {
        rec = null;
        for (const [, s] of streams) for (const t of s.getTracks()) t.stop();
        for (const t of taps) t.stop();
        throw e;
      }
      tick();
      if (convId) await openConversation(convId);
      else await openMeeting(v.id);
    } finally { starting = false; }
  }
  async function end() {
    const r = rec;
    if (!r || r.ending) return;
    r.ending = true;
    $("md-stop").disabled = true;
    await new Promise((f) => setTimeout(f, 400)); // 마지막 0.1초 조각까지 받는다
    if (rec !== r) return;
    rec = null;
    for (const [, s] of r.streams) for (const t of s.getTracks()) t.stop();
    for (const t of r.taps) t.stop();
    await flushNotes(); // 요약에 넣을 메모부터 저장한다
    await api.meetingStop(r.id);
    tick();
  }
  function tick() {
    clearTimeout(tick.h);
    $("rec-bar").classList.toggle("hidden", !rec);
    if (!rec) return;
    const time = clock(Date.now() - Date.parse(views.get(rec.id).startedAt));
    const width = `${Math.min(100, Math.round(Math.sqrt(rec.level) * 100))}%`;
    const quiet = Date.now() - rec.heardAt >= 15000;
    $("rec-time").textContent = `녹음 중 ${time}`;
    const c = cards.get(rec.id);
    if (c && c.isConnected) {
      const t = c.querySelector(".mclock"); if (t) t.textContent = time;
      const lv = c.querySelector(".mlevel i"); if (lv) lv.style.width = width;
      c.querySelector(".mquiet")?.classList.toggle("hidden", !quiet);
    }
    if (page && page.id === rec.id) {
      $("md-clock").textContent = time;
      $("md-level").style.width = width;
      $("md-quiet").classList.toggle("hidden", !quiet);
    }
    tick.h = setTimeout(tick, 250);
  }

  // ── 대화창의 회의 카드 ──
  const toPage = (v) => btn("회의 페이지에서 보기", "ghost mpage", () => openMeeting(v.id));
  async function openFile(id) {
    const x = await api.meetingOpen(id);
    if (!x.ok) toast(x.message);
  }
  function draw(box, v) {
    const scroller = $("messages");
    const stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    if (v.state === "recording") {
      if (box.dataset.state !== "recording") {
        box.textContent = "";
        const h = el("div", "mhead");
        const lv = el("span", "mlevel"); lv.append(el("i"));
        h.append(el("span", "dot"), el("span", "mt", "회의 녹음 중"), el("span", "mclock", clock(v.durationMs)), lv);
        const stop = btn("■ 끝내고 회의록 쓰기", "primary mstop", () => { stop.disabled = true; void end(); });
        const row = el("div", "row");
        row.append(stop, toPage(v));
        box.append(h, el("div", "mquiet msg-err hidden", "소리가 들리지 않습니다. 마이크가 맞는지 확인해 주세요."), el("div", "mlines"), row);
      }
      syncLines(box.querySelector(".mlines"), v.lines.slice(-6), v.partial, v.two);
    } else {
      box.textContent = "";
      if (v.state === "transcribing" || v.state === "writing") {
        const row = el("div", "row");
        row.append(toPage(v));
        box.append(el("div", "mt mbusy", v.state === "writing" ? "회의록을 쓰는 중…" : `남은 말을 받아쓰는 중… ${Math.floor(v.progress * 100)}%`), el("div", "muted", `${clock(v.durationMs)} 녹음 · 다른 일을 하셔도 됩니다. 다 되면 알려 드릴게요.`), row);
      } else if (v.state === "error") {
        box.append(el("div", "mt", "회의록을 만들지 못했습니다"), el("div", "msg-err", v.error || ""));
        const r = el("div", "row");
        if (!v.erased) r.append(btn("다시 하기", "primary", () => api.meetingRetry(v.id)));
        r.append(toPage(v));
        if (v.count) r.append(more(box, v));
        if (!v.erased) r.append(erase(v));
        box.append(r);
      } else done(box, v);
    }
    box.dataset.state = v.state;
    if (stick) scroller.scrollTop = scroller.scrollHeight;
  }
  const who = (t) => [t.owner, t.due].filter(Boolean).join(" · ");
  function done(box, v) {
    const m = v.minutes;
    box.append(el("div", "mt", m.title), el("div", "muted", `${when(v.startedAt)} · ${clock(v.durationMs)}`));
    const sec = (title, items, row) => { if (!items.length) return; box.append(el("div", "mh", title)); const ul = el("ul", "mlist"); for (const i of items) { const li = el("li"); row(li, i); ul.append(li); } box.append(ul); };
    const src = (li, i) => { const s = el("span", i.at !== null ? "mt0" : i.note ? "mfrom" : "mcheck", i.at !== null ? clock(i.at) : i.note ? "메모" : "확인 필요"); if (i.quote) s.title = `“${i.quote}”`; else if (i.at === null) s.title = "녹음에서 이 내용의 근거를 찾지 못했습니다"; li.append(" ", s); };
    sec("요약", m.summary, (li, s) => li.append(s));
    sec("결정한 것", m.decisions, (li, i) => { li.append(i.text); src(li, i); });
    sec("할 일", m.todos, (li, i) => { if (i.done) li.classList.add("done"); li.append(i.text); if (who(i)) li.append(" ", el("span", "mwho", who(i))); src(li, i); });
    sec("정하지 못한 것", m.open, (li, i) => { li.append(i.text); src(li, i); });
    const r = el("div", "row");
    r.append(btn("회의록 파일 열기", "primary", () => openFile(v.id)), toPage(v));
    if (!v.erased) r.append(more(box, v), erase(v));
    else r.append(el("span", "muted", "녹음과 받아쓴 글은 지웠습니다."));
    box.append(r);
  }
  function more(box, v) {
    const b = btn("받아쓴 글 보기", "ghost", async () => {
      const old = box.querySelector(".mfull");
      if (old) { old.remove(); b.textContent = "받아쓴 글 보기"; return; }
      const w = fullLines(await api.meetingLines(v.id), v.two);
      w.classList.add("mfull");
      box.append(w);
      b.textContent = "받아쓴 글 접기";
    });
    return b;
  }
  function erase(v) {
    let sure = false;
    const b = btn("녹음 지우기", "ghost", async () => {
      if (!sure) { sure = true; b.textContent = "녹음과 받아쓴 글을 지울까요? 한 번 더 누르기"; setTimeout(() => { sure = false; b.textContent = "녹음 지우기"; }, 4000); return; }
      await api.meetingErase(v.id);
    });
    return b;
  }

  // ── 회의록 목록 ──
  const renderList = serialized(async () => {
    const list = await api.meetingList();
    const ul = $("mt-list");
    const focused = document.activeElement?.dataset?.id;
    ul.textContent = "";
    if (!list.length) ul.append(el("li", "blank", "아직 회의록이 없습니다. “새 회의”를 누르면 바로 녹음합니다."));
    for (const m of list) {
      const li = el("li");
      const b = btn("", "mrow", () => openMeeting(m.id));
      b.dataset.id = m.id;
      const status = m.state === "transcribing" ? `받아쓰는 중 ${Math.floor(m.progress * 100)}%` : STATE[m.state];
      const text = el("span", "mrow-text");
      text.append(el("span", "mname", m.title), el("span", "muted", `${when(m.startedAt)} · ${clock(m.durationMs)}`));
      b.append(text, el("span", `chip ${m.state}`, status));
      li.append(b);
      ul.append(li);
      if (focused === m.id) b.focus();
    }
  });
  function saveWords() {
    clearTimeout(wordsTimer);
    wordsTimer = 0;
    return api.meetingWords($("mt-words").value).then(() => { $("mt-words-saved").textContent = "저장됨"; }, (e) => toast("단어장을 저장하지 못했습니다: " + errText(e)));
  }
  async function showMeetings() {
    hush();
    showPage("meetings");
    $("mt-words-saved").textContent = "";
    if (!wordsTimer) $("mt-words").value = (await api.meetingSettings()).words;
    $("mt-tool").textContent = "";
    $("mt-new-sys").checked = useSys();
    void api.meetingPrepare();
    await renderList();
  }
  /** 한 번 누르면 바로 녹음한다 */
  async function newMeeting() {
    if (rec) { await openMeeting(rec.id); return; }
    $("mt-tool").textContent = "";
    try { await begin("", $("mt-new-sys").checked); }
    catch (e) { $("mt-tool").append(el("div", "msg-err", errText(e))); }
  }

  // ── 회의 상세 ──
  function flushNotes() {
    clearTimeout(saveTimer);
    const p = page;
    const text = $("md-notes").value;
    if (!p || text === p.saved) return Promise.resolve();
    p.saved = text;
    return api.meetingNotes(p.id, text).then(
      () => { if (page === p) $("md-saved").textContent = "저장됨"; },
      (e) => { p.saved = null; toast("메모를 저장하지 못했습니다: " + errText(e)); });
  }
  // ── 다시 듣기와 고치기 ──
  function hush() {
    if (!sound) return;
    sound.line.classList.remove("playing");
    void sound.ctx.close();
    sound = null;
  }
  async function play(line) {
    const again = sound?.line === line;
    hush();
    if (again || !page) return;
    if (rec) { toast("녹음 중에는 다시 들을 수 없습니다. 들려 드린 소리가 회의에 섞입니다."); return; }
    const t0 = Number(line.dataset.k.split("-")[0]);
    const bytes = await api.meetingAudio(page.id, t0, Number(line.dataset.t1), line.dataset.me === "1");
    if (!bytes) { toast("녹음 소리가 남아 있지 않습니다."); return; }
    hush();
    const pcm = new Int16Array(bytes.slice().buffer);
    const ctx = new AudioContext();
    const buf = ctx.createBuffer(1, pcm.length, 16000);
    const data = buf.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) data[i] = pcm[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    sound = { ctx, line, seconds: buf.duration };
    src.onended = () => { if (sound?.ctx === ctx) hush(); };
    line.classList.add("playing");
    src.start();
  }
  /** 고친 글이 화면에 다시 그려지게 한다 */
  async function redraw() {
    const v = page && (await api.meetingGet(page.id));
    if (v) { views.set(v.id, v); await drawMeeting(v); }
  }
  function edit(line) {
    const span = line.querySelector(".mtext");
    if (!page || !span || line.querySelector(".medit")) return;
    const was = span.dataset.text;
    const t0 = Number(line.dataset.k.split("-")[0]);
    const me = line.dataset.me === "1";
    const id = page.id;
    const input = el("input", "medit");
    input.type = "text";
    input.value = was;
    input.setAttribute("aria-label", "받아쓴 글 고치기 (비우면 줄을 지웁니다)");
    let closed = false;
    const close = async (save) => {
      if (closed) return;
      closed = true;
      const text = input.value;
      input.remove();
      span.classList.remove("hidden");
      if (save && text !== was) { try { await api.meetingEdit(id, t0, me, was, text); } catch (e) { toast(errText(e)); } await redraw(); }
    };
    input.addEventListener("keydown", (e) => {
      if (e.isComposing) return; // 한글을 조합하는 중의 Enter 는 글자를 마치는 것이다
      if (e.key === "Enter") { e.preventDefault(); void close(true); }
      else if (e.key === "Escape") void close(false);
    });
    input.addEventListener("blur", () => void close(true));
    span.classList.add("hidden");
    line.insertBefore(input, span);
    input.focus();
  }
  async function replaceAll() {
    const find = $("md-find").value.trim();
    const to = $("md-repl").value.trim();
    if (!page || !find) { $("md-find").focus(); return; }
    try {
      const n = await api.meetingReplace(page.id, find, to, $("md-learn").checked);
      toast(n.lines + n.minutes ? `받아쓴 글 ${n.lines}곳, 회의록 ${n.minutes}곳을 바꿨습니다.${n.learned ? ` “${to}”을(를) 단어장에 넣었습니다.` : ""}` : `“${find}”을(를) 찾지 못했습니다.`);
    } catch (e) { toast(errText(e)); }
    await redraw();
  }
  async function undo() {
    if (!page) return;
    await api.meetingUndo(page.id);
    await redraw();
  }
  /** 참석자·유형은 요약이 이미 있으면 "다시 만들기"를 눌러야 반영된다고 알려 준다 */
  async function setup(save) {
    if (!page) return;
    try { await save(page.id); } catch (e) { toast(errText(e)); return; }
    if (views.get(page.id)?.minutes) $("md-setup-hint").classList.remove("hidden");
  }

  async function openMeeting(id) {
    await flushNotes();
    hush();
    const [v, settings] = await Promise.all([api.meetingGet(id), api.meetingSettings()]);
    if (!v) { toast("회의를 찾을 수 없습니다."); return; }
    views.set(id, v);
    page = { id, tab: "summary", saved: v.notes, lines: null, had: false, rev: v.rev };
    $("md-kind").textContent = "";
    for (const k of settings.kinds) { const o = el("option", "", k.label); o.value = k.id; $("md-kind").append(o); }
    for (const [field, value] of [["md-people", v.people], ["md-kind", v.kind], ["md-ask", v.ask]]) $(field).value = value;
    $("md-setup-hint").classList.add("hidden");
    $("md-find").value = "";
    $("md-repl").value = "";
    showPage("meeting");
    $("md-title").value = v.title;
    $("md-notes").value = v.notes;
    $("md-saved").textContent = "";
    $("md-lines").textContent = "";
    delete $("md-lines").dataset.drawn;
    $("md-quiet").classList.add("hidden");
    $("md-stop").disabled = false;
    await drawMeeting(v);
    $("meeting").scrollTop = 0;
    tick();
  }
  function showTab() {
    const tabs = !$("md-tabs").classList.contains("hidden");
    $("meeting").classList.toggle("tabbed", tabs);
    $("md-summary").classList.toggle("hidden", !tabs || page.tab !== "summary");
    $("md-script-wrap").classList.toggle("hidden", tabs && page.tab !== "script");
    $("md-notes-wrap").classList.toggle("hidden", tabs && page.tab !== "notes");
    for (const b of $("md-tabs").children) b.setAttribute("aria-selected", String(b.dataset.tab === page.tab));
  }
  function selectTab(tab) {
    page.tab = tab;
    showTab();
  }
  /** 근거 시각을 누르면 받아쓴 글의 그 줄로 간다 */
  function jump(at) {
    selectTab("script");
    const lines = [...$("md-lines").children];
    const hit = lines.filter((e) => Number(e.dataset.k.split("-")[0]) <= at).at(-1) ?? lines[0];
    if (!hit) return;
    hit.scrollIntoView({ block: "center" });
    hit.classList.add("hit");
    setTimeout(() => hit.classList.remove("hit"), 2500);
  }
  function drawSummary(v) {
    const box = $("md-summary");
    box.textContent = "";
    const m = v.minutes;
    const sec = (title, items, row, cls = "mlist") => { if (!items.length) return; box.append(el("h2", "", title)); const ul = el("ul", cls); items.forEach((x, i) => { const li = el("li"); row(li, x, i); ul.append(li); }); box.append(ul); };
    const src = (li, i) => {
      let s;
      if (i.at !== null && !v.erased) { s = btn(clock(i.at), "anchor", () => jump(i.at)); s.title = `“${i.quote}” — 받아쓴 글에서 보기`; }
      else if (i.at !== null) s = el("span", "mt0", clock(i.at));
      else if (i.note) { s = btn("메모", "anchor", () => selectTab("notes")); if (i.quote) s.title = `“${i.quote}”`; }
      else { s = el("span", "mcheck", "확인 필요"); s.title = "녹음에서 이 내용의 근거를 찾지 못했습니다"; }
      li.append(" ", s);
    };
    sec("요약", m.summary, (li, s) => li.append(s));
    sec("결정한 것", m.decisions, (li, i) => { li.append(i.text); src(li, i); });
    sec("할 일", m.todos, (li, t, i) => {
      const label = el("label");
      const cb = el("input"); cb.type = "checkbox"; cb.checked = !!t.done;
      li.classList.toggle("done", cb.checked);
      cb.addEventListener("change", () => { t.done = cb.checked; li.classList.toggle("done", cb.checked); api.meetingTodo(v.id, i, cb.checked).catch((e) => toast(errText(e))); });
      label.append(cb, el("span", "mtodo", t.text));
      li.append(label);
      if (who(t)) li.append(" ", el("span", "mwho", who(t)));
      src(li, t);
    }, "mlist todos");
    sec("정하지 못한 것", m.open, (li, i) => { li.append(i.text); src(li, i); });
    sec("주제별 이야기", m.topics, (li, t) => {
      li.append(el("b", "", t.title));
      if (t.points.length) { const ul = el("ul"); for (const p of t.points) ul.append(el("li", "", p)); li.append(ul); }
    });
    if (!box.children.length) box.append(el("div", "muted", "정리할 내용이 없었습니다."));
  }
  function drawActions(v) {
    const a = $("md-actions");
    a.textContent = "";
    if (v.state === "done" && !v.erased) a.append(btn("요약 다시 만들기", "ghost", async () => { await flushNotes(); await api.meetingRegenerate(v.id); }));
    if (v.state !== "recording") a.append(btn("복사", "ghost", async () => { await flushNotes(); await api.meetingCopy(v.id); toast("회의록을 마크다운으로 복사했습니다."); }));
    if (v.hasFile) a.append(btn("회의록 파일 열기", "ghost", () => openFile(v.id)));
    if (v.state !== "recording") a.append(btn("이 회의에 대해 묻기", "ghost", async () => {
      const c = await api.meetingConversation(v.id);
      await refresh();
      await openConversation(c);
      $("input").focus();
    }));
    if ((v.state === "done" || v.state === "error") && !v.erased) a.append(erase(v));
    if (v.erased) a.append(el("span", "muted", "녹음과 받아쓴 글은 지웠습니다."));
  }
  /** 메모 칸과 (고치는 중인) 제목 칸은 다시 만들지 않는다: 커서와 한글 조합이 유지된다 */
  async function drawMeeting(v) {
    const p = page;
    if (!p || p.id !== v.id) return;
    if (document.activeElement !== $("md-title")) $("md-title").value = v.title;
    for (const [field, value] of [["md-people", v.people], ["md-kind", v.kind], ["md-ask", v.ask]]) if (document.activeElement !== $(field)) $(field).value = value;
    if (v.state === "writing") $("md-setup-hint").classList.add("hidden");
    if (p.rev !== v.rev) { p.rev = v.rev; p.lines = null; delete $("md-lines").dataset.drawn; } // 고친 글은 타자 치듯 다시 보여 주지 않는다
    $("md-fix").classList.toggle("hidden", !v.editable);
    $("md-undo").classList.toggle("hidden", !v.canUndo);
    $("md-lines").classList.toggle("playable", v.hasAudio);
    $("md-lines").classList.toggle("editable", v.editable);
    $("md-script-hint").textContent = [v.hasAudio ? "시각을 누르면 그 부분을 들려 드립니다." : "", v.editable ? "글을 두 번 누르면 고칠 수 있습니다." : ""].filter(Boolean).join(" ");
    $("md-meta").textContent = `${when(v.startedAt)} · ${clock(v.durationMs)}`;
    const recording = v.state === "recording";
    $("md-live").classList.toggle("hidden", !(recording && rec && rec.id === v.id));
    if (!recording) $("md-quiet").classList.add("hidden");
    const st = $("md-status");
    st.textContent = "";
    if (v.state === "transcribing" || v.state === "writing") {
      st.append(el("div", "mt mbusy", v.state === "writing" ? (v.minutes ? "요약을 다시 만드는 중…" : "요약하는 중…") : `남은 말을 받아쓰는 중… ${Math.floor(v.progress * 100)}%`), el("div", "muted", "다른 일을 하셔도 됩니다. 다 되면 알려 드릴게요."));
    } else if (v.state === "error") {
      st.append(el("div", "mt", "회의록을 만들지 못했습니다"), el("div", "msg-err", v.error || ""));
      if (!v.erased) st.append(btn("다시 하기", "primary", () => api.meetingRetry(v.id)));
    } else if (v.state === "done" && v.error) st.append(el("div", "msg-err", `요약을 다시 만들지 못했습니다: ${v.error}`));
    // 처음 요약이 나오면 요약 탭으로. 메모를 적는 중이면 옮기지 않는다
    if (v.minutes && !p.had) p.tab = document.activeElement === $("md-notes") ? "notes" : "summary";
    p.had = !!v.minutes;
    $("md-tabs").classList.toggle("hidden", !v.minutes);
    showTab();
    if (v.minutes) drawSummary(v);
    else $("md-summary").textContent = "";
    $("md-filenote").textContent = v.fileNote ?? "";
    drawActions(v);
    if (v.state === "done") {
      p.lines ??= await api.meetingLines(v.id);
      if (page !== p) return;
      syncLines($("md-lines"), v.erased ? [] : p.lines, [], v.two);
    } else {
      p.lines = null;
      syncLines($("md-lines"), v.lines, v.partial, v.two);
    }
  }

  /** 대화창이 회의 메시지를 그릴 때 부른다 */
  window.renderMeeting = async (box, id) => {
    box.classList.add("mcard");
    cards.set(id, box);
    const v = await api.meetingGet(id);
    if (!v) return; // 기록이 없으면 저장된 글이 그대로 보인다
    views.set(id, v);
    delete box.dataset.state;
    draw(box, v);
  };
  window.meetingIntent = (text) => text.length <= 25 && !/[?？]/.test(text) && /^회의(를|\s)?\s*(녹음|기록|시작)/.test(text);
  window.openMeetingStart = openStart;
  window.renderMeetingList = renderList;
  window.leaveMeeting = () => { void flushNotes(); hush(); page = null; };

  api.onMeeting((v) => {
    views.set(v.id, v);
    const c = cards.get(v.id);
    if (c && c.isConnected) draw(c, v);
    void drawMeeting(v);
    if (shown("meetings")) void renderList();
  });
  api.onOpenMeeting((id) => void openMeeting(id));
  $("open-meetings").addEventListener("click", showMeetings);
  $("md-back").addEventListener("click", showMeetings);
  $("mt-new").addEventListener("click", newMeeting);
  $("mt-new-sys").addEventListener("change", () => keepSys($("mt-new-sys").checked));
  $("md-stop").addEventListener("click", end);
  $("mt-words").addEventListener("input", () => { $("mt-words-saved").textContent = ""; clearTimeout(wordsTimer); wordsTimer = setTimeout(saveWords, 600); });
  $("mt-words").addEventListener("blur", () => { if (wordsTimer) void saveWords(); });
  $("md-people").addEventListener("change", () => void setup((id) => api.meetingPeople(id, $("md-people").value)));
  for (const f of ["md-kind", "md-ask"]) $(f).addEventListener("change", () => void setup((id) => api.meetingStyle(id, $("md-kind").value, $("md-ask").value)));
  $("md-replace").addEventListener("click", replaceAll);
  $("md-undo").addEventListener("click", undo);
  for (const f of ["md-find", "md-repl"]) $(f).addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) void replaceAll(); });
  $("md-lines").addEventListener("click", (e) => {
    const at = e.target.closest(".mt0");
    if (at && $("md-lines").classList.contains("playable")) void play(at.parentElement);
  });
  $("md-lines").addEventListener("dblclick", (e) => {
    const line = e.target.closest(".mline");
    if (line && !e.target.closest(".mt0") && $("md-lines").classList.contains("editable")) edit(line);
  });
  // 키보드: 줄에 초점을 두고 Enter 로 고치고, 스페이스로 듣는다
  $("md-lines").addEventListener("keydown", (e) => {
    const line = e.target.classList.contains("mline") ? e.target : null;
    if (!line) return;
    if (e.key === "Enter" && $("md-lines").classList.contains("editable")) { e.preventDefault(); edit(line); }
    else if (e.key === " " && $("md-lines").classList.contains("playable")) { e.preventDefault(); void play(line); }
  });
  $("md-title").addEventListener("change", () => { if (page) void api.meetingTitle(page.id, $("md-title").value); });
  $("md-title").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) $("md-title").blur(); });
  $("md-notes").addEventListener("input", () => { $("md-saved").textContent = ""; clearTimeout(saveTimer); saveTimer = setTimeout(flushNotes, 600); });
  $("md-notes").addEventListener("blur", () => void flushNotes());
  for (const b of $("md-tabs").children) b.addEventListener("click", () => selectTab(b.dataset.tab));
  $("rec-start").addEventListener("click", openStart);
  $("rec-stop").addEventListener("click", end);
  $("rec-time").addEventListener("click", () => { if (rec) void openMeeting(rec.id); });
  // 화면이 다시 열렸는데 녹음 중인 회의가 남아 있으면(화면이 죽었던 경우) 거기까지로 끝낸다
  void api.meetingActive().then((id) => { if (id && !rec) void api.meetingStop(id); });
})();
