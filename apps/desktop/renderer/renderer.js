"use strict";
/* 화면. 모델의 답과 파일에서 온 글은 항상 textContent 로만 넣는다(HTML 로 해석하지 않는다). */
const $ = (id) => document.getElementById(id);
const api = window.drco;
let state = null;
let currentConv = null; // 대화 id
const asking = new Set();

function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.classList.remove("hidden");
  setTimeout(() => t.classList.add("hidden"), 2600);
}

/** **굵게** 만 지원하는 가벼운 서식. 노드를 직접 만들어 넣는다. */
function renderText(el, text) {
  el.textContent = "";
  const parts = String(text).split(/(\*\*[^*]+\*\*)/g);
  for (const p of parts) {
    if (p.startsWith("**") && p.endsWith("**") && p.length > 4) {
      const b = document.createElement("strong");
      b.textContent = p.slice(2, -2);
      el.appendChild(b);
    } else {
      el.appendChild(document.createTextNode(p));
    }
  }
}

function addMessage(m) {
  $("empty")?.remove();
  const box = document.createElement("div");
  box.className = "msg " + m.role + (m.kind === "unknown" ? " unknown" : "") + (m.kind === "ungrounded" ? " ungrounded" : "");
  box.dataset.id = String(m.id ?? "");
  if (m.role === "assistant" && m.kind === "unknown") {
    const tag = document.createElement("div");
    tag.className = "tag";
    tag.textContent = "근거 없음";
    box.appendChild(tag);
  }
  const body = document.createElement("div");
  body.className = "body";
  renderText(body, m.text);
  box.appendChild(body);
  if (m.role === "assistant" && m.sources && m.sources.length) {
    const label = document.createElement("div");
    label.className = "src-label";
    label.textContent = "근거 (눌러서 열기)";
    box.appendChild(label);
    const wrap = document.createElement("div");
    wrap.className = "sources";
    for (const s of m.sources) {
      const b = document.createElement("button");
      b.className = "src";
      b.textContent = s.label;
      b.title = "열기 (오른쪽 클릭: 폴더에서 보기)";
      b.dataset.label = s.label;
      b.addEventListener("click", async () => {
        const r = await api.openSource(s.label);
        if (!r.ok) toast("열 수 없습니다: " + (r.message || ""));
      });
      b.addEventListener("contextmenu", async (e) => {
        e.preventDefault();
        const r = await api.revealSource(s.label);
        if (!r.ok) toast("열 수 없습니다: " + (r.message || ""));
      });
      wrap.appendChild(b);
    }
    box.appendChild(wrap);
  }
  $("messages").appendChild(box);
  $("messages").scrollTop = $("messages").scrollHeight;
  return box;
}

function addError(text) {
  const box = document.createElement("div");
  box.className = "msg error";
  box.textContent = text;
  $("messages").appendChild(box);
  $("messages").scrollTop = $("messages").scrollHeight;
}

function setBusy(busy, text) {
  $("send").classList.toggle("hidden", busy);
  $("cancel").classList.toggle("hidden", !busy);
  $("input").disabled = busy;
  $("progress").classList.toggle("hidden", !busy);
  if (busy) $("progress").textContent = text || "생각하는 중…";
}

let openSeq = 0;
async function openConversation(id) {
  const seq = ++openSeq;
  currentConv = id;
  $("inbox").classList.add("hidden");
  $("briefing").classList.add("hidden");
  $("chat").classList.remove("hidden");
  const msgs = await api.messages(id);
  if (seq !== openSeq) return; // 그 사이 다른 대화를 열었다: 이 결과는 그리지 않는다
  $("messages").textContent = ""; // 받아 온 뒤에 지우고 한 번에 그린다(두 대화가 섞이지 않게)
  if (msgs.length === 0) {
    const e = document.createElement("div");
    e.id = "empty";
    e.className = "empty";
    e.append("폴더를 지정하지 않고 물어보세요.", document.createElement("br"), "예: “환불 API 출시일은 언제지?”");
    $("messages").appendChild(e);
  }
  for (const m of msgs) addMessage(m);
  setBusy(asking.has(id));
  renderConvList();
}

function renderConvList() {
  const ul = $("conv-list");
  ul.textContent = "";
  for (const c of state.conversations) {
    const li = document.createElement("li");
    if (c.id === currentConv) li.classList.add("active");
    const t = document.createElement("span");
    t.className = "t";
    t.textContent = c.title;
    const x = document.createElement("button");
    x.className = "x";
    x.textContent = "✕";
    x.title = "대화 삭제";
    x.addEventListener("click", async (e) => {
      e.stopPropagation();
      await api.deleteConversation(c.id);
      if (currentConv === c.id) currentConv = null;
      await refresh();
      if (!currentConv) await startConversation();
    });
    li.append(t, x);
    li.addEventListener("click", () => openConversation(c.id));
    ul.appendChild(li);
  }
}

function renderSetup() {
  if (!$("setup").classList.contains("hidden")) void renderDbs();
  const ul = $("grant-list");
  ul.textContent = "";
  for (const g of state.grants) {
    const li = document.createElement("li");
    const n = document.createElement("span");
    n.className = "n";
    n.textContent = g.name;
    const p = document.createElement("span");
    p.className = "p muted";
    p.textContent = g.path + (g.access === "read" ? "  (읽기 전용)" : "  (읽기+쓰기: 바꾸려면 승인 필요)");
    const x = document.createElement("button");
    x.className = "ghost";
    x.textContent = "허락 취소";
    x.addEventListener("click", async () => { await api.removeFolder(g.id); await refresh(); });
    const w = document.createElement("button");
    w.className = "ghost toggle-write";
    w.textContent = g.access === "readwrite" ? "쓰기 허락 끄기" : "쓰기도 허락";
    w.addEventListener("click", async () => { await api.setAccess(g.id, g.access === "readwrite" ? "read" : "readwrite"); await refresh(); });
    li.append(n, p, w, x);
    ul.appendChild(li);
  }
  if (state.grants.length === 0) {
    const li = document.createElement("li");
    li.textContent = "아직 허락한 폴더가 없습니다. 폴더를 하나 추가하면 시작할 수 있습니다.";
    ul.appendChild(li);
  }
  const ex = $("exclude-list");
  ex.textContent = "";
  for (const kind of ["dirs", "files"]) {
    for (const name of state.excludes[kind]) {
      const li = document.createElement("li");
      const n = document.createElement("span");
      n.className = "p";
      n.textContent = name + (kind === "dirs" ? "  (폴더)" : "  (파일)");
      const x = document.createElement("button");
      x.className = "ghost";
      x.textContent = "삭제";
      x.addEventListener("click", async () => { await api.removeExclude(name, kind === "dirs" ? "dir" : "file"); await refresh(); });
      li.append(n, x);
      ex.appendChild(li);
    }
  }
}

// 같은 화면을 그리는 일이 겹쳐 돌면(상태 알림과 직접 호출) 목록이 두 번 그려지므로, 한 번에 하나만 돌리고 그 사이 온 요청은 끝난 뒤 한 번 더 돈다
function serialized(fn) {
  let running = false;
  let again = false;
  return async () => {
    if (running) { again = true; return; }
    running = true;
    try { do { again = false; await fn(); } while (again); } finally { running = false; }
  };
}
const renderScreen = serialized(async () => {
  const st = await api.screenStatus();
  $("screen-hotkey").textContent = st.hotkeyOk ? `단축키: ${st.hotkey}` : `단축키 ${st.hotkey} 를 등록하지 못했습니다(다른 프로그램이 쓰고 있을 수 있습니다). 트레이 메뉴의 "지금 화면에 대해 묻기"는 쓸 수 있습니다.`;
  $("screen-browser-btn").textContent = st.browserRegistered ? "브라우저 연결 다시 등록" : "브라우저 확장 연결";
  $("screen-browser-msg").textContent = st.browserRegistered ? `연결됨. 확장 프로그램은 브라우저의 확장 관리 화면에서 '압축해제된 확장 프로그램을 로드'로 이 폴더를 고르면 됩니다: ${st.extensionDir}` : "";
  $("screen-explorer-btn").textContent = st.explorerMenu ? "탐색기 우클릭 메뉴 끄기" : "탐색기 우클릭 메뉴 켜기";
  $("screen-explorer-msg").textContent = st.explorerMenu ? "폴더를 우클릭하면 'Dr.Co 에게 묻기'가 나옵니다." : "";
});
$("screen-browser-btn").addEventListener("click", async () => {
  const r = await api.screenRegisterBrowser();
  if (!r.ok) toast("등록하지 못했습니다: " + (r.error || ""));
  await renderScreen();
});
$("screen-explorer-btn").addEventListener("click", async () => {
  const st = await api.screenStatus();
  const r = await api.screenExplorerMenu(!st.explorerMenu);
  if (!r.ok) toast("처리하지 못했습니다: " + (r.error || ""));
  await renderScreen();
});
const CONN_STATUS = { new: "연결 중", connected: "연결됨", needs_reauth: "다시 연결 필요", error: "오류" };
const renderConnectors = serialized(async () => {
  const ul = $("conn-list");
  ul.textContent = "";
  const list = await api.connectorList();
  if (list.length === 0) { const li = document.createElement("li"); li.className = "muted"; li.textContent = "연결한 외부 도구가 없습니다."; ul.appendChild(li); }
  for (const c of list) {
    const li = document.createElement("li");
    const n = document.createElement("span");
    n.className = "n";
    n.textContent = c.name;
    const p = document.createElement("span");
    p.className = "p muted";
    p.textContent = `${CONN_STATUS[c.status] || c.status}${c.who ? " · " + c.who : ""} · 항목 ${c.items}개(내 열린 일 ${c.openMine}개)${c.lastSyncAt ? " · 마지막 동기화 " + new Date(c.lastSyncAt).toLocaleString("ko-KR") : ""}${c.lastError ? " · " + c.lastError : ""}`;
    if (c.status === "needs_reauth" || c.status === "error") p.classList.add("msg-err");
    const sy = document.createElement("button");
    sy.className = "ghost conn-sync";
    sy.textContent = "지금 동기화";
    sy.addEventListener("click", async () => { sy.disabled = true; const r = await api.connectorSync(c.id); toast(r.ok ? `변경 ${r.added + r.changed}개를 가져왔습니다` : r.error || "동기화하지 못했습니다"); await refresh(); await renderConnectors(); });
    const x = document.createElement("button");
    x.className = "ghost conn-del";
    x.textContent = "연결 해제";
    x.addEventListener("click", async () => { await api.connectorDisconnect(c.id); await refresh(); await renderConnectors(); });
    li.append(n, p, sy, x);
    ul.appendChild(li);
  }
});
function syncConnForm() {
  const k = $("conn-kind").value;
  $("conn-base-row").classList.toggle("hidden", !["jira", "gitlab"].includes(k));
  $("conn-email-row").classList.toggle("hidden", k !== "jira");
  $("conn-files-row").classList.toggle("hidden", k !== "figma");
  $("conn-token-row").classList.toggle("hidden", k === "gchat");
  $("conn-oauth-row").classList.toggle("hidden", k !== "gchat");
}

const renderDbs = serialized(async () => {
  const ul = $("db-list");
  ul.textContent = "";
  for (const d of state.dbs || []) {
    const li = document.createElement("li");
    const n = document.createElement("span");
    n.className = "n";
    n.textContent = d.name;
    const p = document.createElement("span");
    p.className = "p muted";
    p.textContent = d.usable ? `${d.shown} (읽기 전용)${d.openFindings ? ` · 문서와 어긋난 수치 ${d.openFindings}개` : ""}` : `${d.shown} · 사용할 수 없음: ${d.reason}`;
    const x = document.createElement("button");
    x.className = "ghost";
    x.textContent = "연결 해제";
    x.addEventListener("click", async () => { await api.dbDisconnect(d.id); await refresh(); });
    li.append(n, p, x);
    ul.appendChild(li);
  }
  const cu = $("db-candidates");
  cu.textContent = "";
  for (const c of await api.dbCandidates()) {
    const li = document.createElement("li");
    const n = document.createElement("span");
    n.className = "n";
    n.textContent = c.engine === "sqlite" ? "SQLite" : c.engine;
    const p = document.createElement("span");
    p.className = "p muted";
    p.textContent = c.address ? `${c.address} · ${c.source}` : c.source;
    li.append(n, p);
    if (c.supported && c.connectPath) {
      const b = document.createElement("button");
      b.className = "primary";
      b.textContent = "읽기 전용으로 연결";
      b.addEventListener("click", async () => { const r = await api.dbConnect(c.connectPath); if (!r.ok) toast(r.message || "연결하지 못했습니다"); await refresh(); });
      li.appendChild(b);
    } else {
      const m = document.createElement("span");
      m.className = "muted";
      m.textContent = "후보(아직 연결할 수 없음)";
      li.appendChild(m);
    }
    cu.appendChild(li);
  }
});

function showSetup(show) {
  $("setup").classList.toggle("hidden", !show);
  $("chat").classList.toggle("hidden", show);
  if (show) { $("briefing").classList.add("hidden"); $("inbox").classList.add("hidden"); }
  $("close-setup").classList.toggle("hidden", state.grants.length === 0);
  if (show) { void renderDbs(); void renderPersona(); void renderConnectors(); void renderScreen(); }
}

// ── 온보딩 ──
const OB_NAMES = ["폴더", "Claude", "직무", "배치", "브리핑"];
let obStep = 0;
function obShow(n) {
  obStep = n;
  for (const el of ["setup", "chat", "briefing", "inbox"]) $(el).classList.add("hidden");
  $("onboard").classList.remove("hidden");
  const bar = $("ob-steps");
  bar.textContent = "";
  OB_NAMES.forEach((t, i) => {
    const sp = document.createElement("span");
    sp.textContent = `${i + 1} ${t}`;
    sp.className = i + 1 === n ? "on" : i + 1 < n ? "done" : "";
    bar.appendChild(sp);
  });
  for (let i = 1; i <= 5; i++) $(`ob-${i}`).classList.toggle("hidden", i !== n);
  window.__obStep = n;
}
function renderObGrants() {
  const ul = $("ob-grants");
  ul.textContent = "";
  for (const g of state.grants) {
    const li = document.createElement("li");
    li.className = "pl";
    li.textContent = `${g.name}  ${g.path}`;
    ul.appendChild(li);
  }
  $("ob-next-1").disabled = state.grants.length === 0;
  $("ob-index").textContent = state.index.running ? "폴더를 살펴보는 중…" : state.grants.length ? `파일 ${state.index.files}개 파악함` : "";
}
const BRAIN_LABEL = { claude: "Claude", gpt: "GPT", gemini: "Gemini" };
/** 두뇌 선택 상자·로그인 단추·제한 모드 안내를 그린다(설정 화면과 온보딩이 같은 코드를 쓴다) */
function renderBrain(ids) {
  const b = state.brain;
  const sel = $(ids.select);
  if (sel.options.length !== b.available.length || sel.value !== b.id) {
    sel.textContent = "";
    for (const id of b.available) { const o = document.createElement("option"); o.value = id; o.textContent = BRAIN_LABEL[id] || id; sel.appendChild(o); }
    sel.value = b.id;
  }
  $(ids.login).classList.toggle("hidden", b.id !== "gpt" || state.login.state === "ready");
  const lim = $(ids.limited);
  lim.classList.toggle("hidden", b.limited.length === 0);
  const parts = [];
  if (b.limited.length) parts.push(`${BRAIN_LABEL[b.id]} 에서는 일부 기능이 제한됩니다: ` + b.limited.map((l) => `${l.feature}(${l.reason})`).join("; "));
  for (const n of b.notices || []) parts.push(`알아 두세요: ${n}`);
  lim.classList.toggle("hidden", parts.length === 0);
  lim.textContent = parts.join("  ");
}
async function chooseBrain(id) {
  await api.setBrain(id);
  await refresh();
}
async function brainLogin() {
  const r = await api.brainLogin();
  toast(r.ok ? "브라우저에서 로그인을 마친 뒤 \"다시 확인\"을 누르세요." : r.message || "로그인을 시작하지 못했습니다.");
}
async function obLogin() {
  renderBrain({ select: "ob-brain", login: "ob-brain-login", limited: "ob-limited" });
  const g = await api.onboardLogin();
  $("ob-login-title").textContent = g.title;
  const ol = $("ob-login-steps");
  ol.textContent = "";
  for (const t of g.steps) { const li = document.createElement("li"); li.textContent = t; ol.appendChild(li); }
  $("ob-login-link").textContent = g.link ? `안내 주소: ${g.link}` : "";
  $("ob-next-2").disabled = g.level !== "ok";
  window.__obLogin = g.state;
}
function packCard(r, checked) {
  const d = document.createElement("div");
  d.className = "packcard";
  const l = document.createElement("label");
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.value = r.packId;
  cb.checked = checked;
  const n = document.createElement("span");
  n.textContent = r.name;
  const sc = document.createElement("span");
  sc.className = "score";
  sc.textContent = r.recommended ? `추천 · 적합도 ${r.score}` : `적합도 ${r.score}`;
  l.append(cb, n, sc);
  const why = document.createElement("div");
  why.className = "why";
  why.textContent = r.reasons.join(" · ");
  const ds = document.createElement("div");
  ds.className = "why";
  ds.textContent = `${r.description}${r.agents.length ? " — 에이전트: " + r.agents.join(", ") : ""}`;
  d.append(l, why, ds);
  return d;
}
async function obRecommend() {
  const box = $("ob-packs");
  box.textContent = "";
  for (const r of await api.onboardRecommend()) box.appendChild(packCard(r, r.recommended));
}
function renderPlacements(ul, list) {
  ul.textContent = "";
  if (list.length === 0) { const li = document.createElement("li"); li.className = "pl muted"; li.textContent = "배치된 에이전트가 없습니다."; ul.appendChild(li); }
  for (const p of list) {
    const li = document.createElement("li");
    li.className = "pl";
    li.textContent = `[${p.packName}] ${p.agentName} → ${p.unitName} (${p.reason})`;
    ul.appendChild(li);
  }
}
async function showOnboard() {
  obShow(1);
  renderObGrants();
}
const DAYS = ["일", "월", "화", "수", "목", "금", "토"];
const KIND_TEXT = { create: "새 파일", overwrite: "덮어쓰기", edit: "수정", delete: "삭제", move: "이동" };

function card(c) {
  const d = document.createElement("div");
  d.className = "wcard";
  d.dataset.id = String(c.id);
  const t = document.createElement("div");
  t.className = "wt";
  t.textContent = c.title;
  const pre = document.createElement("pre");
  pre.textContent = c.lines.join("\n");
  const acts = document.createElement("div");
  acts.className = "acts";
  const ok = document.createElement("button");
  ok.className = "primary approve";
  ok.textContent = "승인";
  ok.addEventListener("click", async () => {
    const r = await api.approve(c.id, c.opHash);
    toast(r.ok ? "실행했습니다" : "실행하지 못했습니다: " + r.message);
    await refresh();
    await renderInbox();
  });
  const no = document.createElement("button");
  no.className = "ghost reject";
  no.textContent = "거절";
  no.addEventListener("click", async () => { await api.reject(c.id); await refresh(); await renderInbox(); });
  acts.append(ok, no);
  d.append(t, pre, acts);
  return d;
}

const renderInbox = serialized(async () => {
  const cards = await api.inbox();
  const extCards = await api.extInbox();
  const box = $("inbox-cards");
  box.textContent = "";
  if (cards.length === 0 && extCards.length === 0) {
    const p = document.createElement("div");
    p.className = "muted";
    p.textContent = "승인을 기다리는 요청이 없습니다.";
    box.appendChild(p);
  }
  const batches = new Map();
  for (const c of cards) {
    if (c.batchId) { if (!batches.has(c.batchId)) batches.set(c.batchId, []); batches.get(c.batchId).push(c); }
    else box.appendChild(card(c));
  }
  for (const [bid, list] of batches) {
    const w = document.createElement("div");
    w.className = "wbatch";
    const h = document.createElement("div");
    h.className = "bh";
    h.textContent = `${list[0].delegation || "위임"}: 변경 ${list.length}개`;
    w.appendChild(h);
    for (const c of list) w.appendChild(card(c));
    const all = document.createElement("button");
    all.className = "primary approve-batch";
    all.textContent = `이 ${list.length}개 모두 승인`;
    all.addEventListener("click", async () => { const r = await api.approveBatch(list.map((c) => ({ id: c.id, opHash: c.opHash }))); toast(`${r.done}개 실행${r.failed ? `, ${r.failed}개 실패` : ""}`); await refresh(); await renderInbox(); });
    w.appendChild(all);
    box.appendChild(w);
  }
  for (const x of extCards) {
    const d = document.createElement("div");
    d.className = "wcard extcard";
    const t = document.createElement("div");
    t.className = "wt";
    t.textContent = x.kind === "comment" ? `외부 도구에 댓글 (${x.connName})` : `Google Chat 메시지 (${x.connName})`;
    const pre = document.createElement("pre");
    pre.textContent = x.preview;
    const warn = document.createElement("div");
    warn.className = "muted warn";
    warn.textContent = "보내면 되돌릴 수 없습니다.";
    const acts = document.createElement("div");
    acts.className = "acts";
    const ok = document.createElement("button");
    ok.className = "primary ext-approve";
    ok.textContent = "승인하고 보내기";
    ok.addEventListener("click", async () => { const r = await api.extApprove(x.id, x.opHash); toast(r.ok ? "보냈습니다" : "보내지 못했습니다: " + r.message); await refresh(); await renderInbox(); });
    const no = document.createElement("button");
    no.className = "ghost ext-reject";
    no.textContent = "거절";
    no.addEventListener("click", async () => { await api.extReject(x.id); await refresh(); await renderInbox(); });
    acts.append(ok, no);
    d.append(t, pre, warn, acts);
    box.appendChild(d);
  }
  const jl = $("journal-list");
  jl.textContent = "";
  for (const j of await api.journal()) {
    const li = document.createElement("li");
    const n = document.createElement("span");
    n.className = "p";
    n.textContent = `${KIND_TEXT[j.kind] || j.kind}: ${j.label}${j.undone ? "  (되돌림)" : ""}${j.undoError ? "  · " + j.undoError : ""}`;
    li.appendChild(n);
    if (!j.undone) {
      const b = document.createElement("button");
      b.className = "ghost undo";
      b.textContent = "되돌리기";
      b.addEventListener("click", async () => { const r = await api.undo(j.id); toast(r.ok ? "되돌렸습니다" : "되돌리지 못했습니다: " + r.message); await refresh(); await renderInbox(); });
      li.appendChild(b);
    }
    jl.appendChild(li);
  }
  const dl = $("delegation-list");
  dl.textContent = "";
  for (const d of await api.delegationList()) {
    const li = document.createElement("li");
    const n = document.createElement("span");
    n.className = "p";
    n.textContent = `${d.name} · ${d.folder} · 매주 ${DAYS[d.weekday]} ${d.time} · ${d.instruction}`;
    const run = document.createElement("button");
    run.className = "ghost";
    run.textContent = "지금 실행";
    run.addEventListener("click", async () => { run.disabled = true; const r = await api.delegationRun(d.id); toast(r.error ? "실행하지 못했습니다: " + r.error : `제안 ${r.proposed}개를 승인함에 올렸습니다`); await refresh(); await renderInbox(); });
    const del = document.createElement("button");
    del.className = "ghost";
    del.textContent = "삭제";
    del.addEventListener("click", async () => { await api.delegationRemove(d.id); await renderInbox(); });
    li.append(n, run, del);
    dl.appendChild(li);
  }
  const sel = $("dg-root");
  sel.textContent = "";
  for (const g of state.grants.filter((x) => x.access === "readwrite")) {
    const o = document.createElement("option");
    o.value = g.id;
    o.textContent = g.name;
    sel.appendChild(o);
  }
});

async function showInbox() {
  $("setup").classList.add("hidden");
  $("chat").classList.add("hidden");
  $("briefing").classList.add("hidden");
  $("inbox").classList.remove("hidden");
  await renderInbox();
}

function chip(label, loc) {
  const b = document.createElement("button");
  b.className = "src";
  b.textContent = label + (loc ? ` · ${loc}` : "");
  b.dataset.label = label;
  b.title = "열기";
  b.addEventListener("click", async () => {
    const r = await api.openSource(label);
    if (!r.ok) toast("열 수 없습니다: " + (r.message || ""));
  });
  return b;
}

const STATUS_TEXT = { open: "", reopened: "다시 열림", claimed_unverified: "완료 주장(미확인)", done_verified: "완료(확인됨)" };

function renderEntry(e, withReason) {
  const d = document.createElement("div");
  d.className = "entry";
  const t = document.createElement("div");
  t.textContent = e.text + (e.owner ? `  · ${e.owner}` : "");
  d.appendChild(t);
  const why = document.createElement("div");
  why.className = "why";
  why.textContent = withReason ? e.reason : "";
  if (withReason) d.appendChild(why);
  if (e.flags && e.flags.length) {
    const f = document.createElement("div");
    f.className = "flag";
    f.textContent = e.flags.join(" · ");
    d.appendChild(f);
  }
  if (e.status && STATUS_TEXT[e.status] && !(e.flags || []).some((f) => f.includes("확인"))) {
    const s = document.createElement("div");
    s.className = "flag";
    s.textContent = STATUS_TEXT[e.status];
    d.appendChild(s);
  }
  const wrap = document.createElement("div");
  wrap.className = "sources";
  for (const s of e.sources) wrap.appendChild(chip(s.label, s.loc));
  for (const l of e.links || []) {
    const b = document.createElement("button");
    b.className = "src link";
    b.textContent = l.label + " ↗";
    b.dataset.url = l.url;
    b.title = "브라우저로 열기";
    b.addEventListener("click", async () => { const r = await api.openLink(l.url); if (!r.ok) toast("열 수 없습니다"); });
    wrap.appendChild(b);
  }
  d.appendChild(wrap);
  return d;
}

async function renderBriefing() {
  const b = await api.briefing();
  const box = $("b-sections");
  box.textContent = "";
  if (!b) {
    $("b-meta").textContent = "";
    const p = document.createElement("div");
    p.className = "muted";
    p.textContent = "아직 준비된 브리핑이 없습니다. 폴더를 파악하고 나면 아침이나 저녁에 미리 만들어 둡니다.";
    box.appendChild(p);
  } else {
    $("b-meta").textContent = `${b.forDate} 기준 · ${new Date(b.preparedAt).toLocaleString("ko-KR")}에 준비됨`;
    if (b.sections.length === 0) {
      const p = document.createElement("div");
      p.className = "muted";
      p.textContent = "챙길 일이 없습니다.";
      box.appendChild(p);
    }
    for (const s of b.sections) {
      const sec = document.createElement("div");
      sec.className = "bsec " + s.id;
      const h = document.createElement("h3");
      h.textContent = `${s.title} (${s.entries.length})`;
      sec.appendChild(h);
      for (const e of s.entries) sec.appendChild(renderEntry(e, true));
      box.appendChild(sec);
    }
  }
  const feed = await api.feed();
  const ul = $("feed-list");
  ul.textContent = "";
  for (const p of feed.filter((x) => x.kind !== "briefing")) {
    const li = document.createElement("li");
    li.className = (p.seen ? "" : "unseen ") + (p.urgent ? "urgent" : "");
    const t = document.createElement("div");
    t.className = "t";
    t.textContent = `${p.title}  ·  ${new Date(p.createdAt).toLocaleString("ko-KR")}`;
    li.appendChild(t);
    for (const e of p.entries) li.appendChild(renderEntry({ text: e.text, reason: e.reason, sources: e.sources, links: e.links, flags: [], status: "" }, true));
    ul.appendChild(li);
  }
  if (feed.length === 0) { const li = document.createElement("li"); li.className = "muted"; li.textContent = "새 소식이 없습니다."; ul.appendChild(li); }
  $("me-input").value = state.me || "";
  const au = state.autonomy;
  $("budget").textContent = `오늘 자율 작업: ${au.spentTokens.toLocaleString()} / ${au.budgetTokens.toLocaleString()} 토큰${au.paused ? (au.pausedBy === "limit" ? " (구독 한도의 자율 작업 몫에 도달해 멈춤, 대화는 계속 가능)" : " (한도 도달, 대화는 계속 가능)") : ""}`;
  renderBrain({ select: "brain-select", login: "brain-login", limited: "brain-limited" });
  const bl = state.brain.limits;
  $("limits").textContent = bl
    ? `${bl.reached ? "한도에 도달했습니다. " : ""}구독 사용량: ${bl.windows.map((w) => `${w.label} ${Math.round(w.used * 100)}%`).join(" · ")}${bl.plan ? ` (${bl.plan})` : ""} · 자율 작업은 ${Math.round(au.limitShare * 100)}%까지만 씁니다`
    : "구독 사용량: 아직 알 수 없음";
  if (state.unseen > 0) await api.markFeedSeen();
  window.__briefingShownAt = performance.now();
}

async function showBriefing() {
  $("inbox").classList.add("hidden");
  $("setup").classList.add("hidden");
  $("chat").classList.add("hidden");
  $("briefing").classList.remove("hidden");
  await renderBriefing();
}

function renderStatus() {
  const pw = $("pending");
  pw.textContent = String(state.pendingWrites || 0);
  pw.classList.toggle("hidden", !state.pendingWrites);
  const u = $("unseen");
  u.textContent = String(state.unseen);
  u.classList.toggle("hidden", !state.unseen);
  const i = state.index;
  $("index-status").textContent = i.error ? "색인 오류: " + i.error : i.running ? "폴더를 읽는 중…" : i.lastFinishedAt ? `파일 ${i.files.toLocaleString()}개 파악함` : "";
  const b = $("login-banner");
  b.classList.toggle("hidden", state.login.state === "ready");
  b.textContent = state.login.text;
}

async function refresh() {
  state = await api.state();
  renderStatus();
  renderConvList();
  renderSetup();
  const first = state.grants.length === 0;
  if (first && state.onboarded) showSetup(true);
  if (!$("onboard").classList.contains("hidden") && obStep === 1) renderObGrants();
}

async function startConversation() {
  const c = await api.createConversation();
  state = await api.state();
  await openConversation(c.id);
}

let sending = false;
async function send() {
  const text = $("input").value.trim();
  if (!text || !state || state.grants.length === 0 || sending) return;
  sending = true; // 대화를 만드는 사이 Enter 를 또 눌러도 두 번 보내지 않는다
  $("input").value = "";
  try { if (!currentConv) await startConversation(); } finally { sending = false; }
  const id = currentConv;
  if (asking.has(id)) { $("input").value = text; return; }
  addMessage({ role: "user", text });
  asking.add(id);
  setBusy(true);
  api.ask(id, text);
}

api.onEvent(({ convId, event }) => {
  if (event.type === "progress") {
    if (convId === currentConv) $("progress").textContent = event.text;
    return;
  }
  asking.delete(convId);
  if (convId !== currentConv) { refresh(); return; }
  setBusy(false);
  if (event.type === "final") addMessage(event.message);
  else addError("답을 만들지 못했습니다: " + event.message);
  $("input").focus();
  refresh();
});
api.onState(async () => { await refresh(); if (!$("briefing").classList.contains("hidden")) await renderBriefing(); if (!$("inbox").classList.contains("hidden")) await renderInbox(); });

$("composer").addEventListener("submit", (e) => { e.preventDefault(); send(); });
$("input").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });
$("cancel").addEventListener("click", () => { if (currentConv) api.cancel(currentConv); });
$("new-conv").addEventListener("click", async () => { $("inbox").classList.add("hidden"); $("briefing").classList.add("hidden"); $("chat").classList.remove("hidden"); await startConversation(); });
$("open-briefing").addEventListener("click", showBriefing);
$("open-inbox").addEventListener("click", showInbox);
$("ob-add-folder").addEventListener("click", async () => {
  const r = await api.addFolder();
  $("ob-grant-msg").textContent = r.ok ? "" : r.message || "";
  $("ob-grant-msg").className = r.ok ? "msg" : "msg msg-err";
  await refresh();
  renderObGrants();
});
$("ob-next-1").addEventListener("click", async () => { obShow(2); await obLogin(); });
$("ob-recheck").addEventListener("click", obLogin);
$("ob-next-2").addEventListener("click", async () => { obShow(3); await obRecommend(); });
$("ob-next-3").addEventListener("click", async () => {
  const ids = [...document.querySelectorAll("#ob-packs input:checked")].map((c) => c.value);
  const pl = await api.onboardApply(ids);
  renderPlacements($("ob-placements"), pl);
  obShow(4);
});
$("ob-next-4").addEventListener("click", async () => {
  obShow(5);
  $("ob-progress").textContent = "문서를 읽는 중…";
  let r;
  try { r = await api.onboardFirst(); } catch (e) { r = { error: String(e && e.message ? e.message : e) }; }
  if (r.error) {
    // 실패해도 멈춰 있지 않게: 다시 해 보거나 브리핑 없이 끝낼 수 있다
    $("ob-progress").textContent = "첫 브리핑을 만들지 못했습니다";
    $("ob-summary").textContent = `${r.error} — 4단계로 돌아가 다시 해 보거나, 아래 단추로 지금은 건너뛸 수 있습니다(문서는 PC가 한가할 때 이어서 읽습니다).`;
    $("ob-finish").textContent = "건너뛰고 시작하기";
    $("ob-finish").classList.remove("hidden");
    return;
  }
  $("ob-progress").textContent = "첫 브리핑이 준비됐습니다";
  $("ob-summary").textContent = `문서 ${r.read}개를 읽어 일 ${r.items}개를 찾았습니다.${r.remaining ? ` 나머지 ${r.remaining}개 문서는 PC가 한가할 때 이어서 읽습니다.` : ""}${r.failed ? ` (읽지 못한 문서 ${r.failed}개)` : ""}`;
  $("ob-finish").classList.remove("hidden");
  window.__obFirst = r;
});
$("ob-finish").addEventListener("click", async () => { await api.onboardFinish(); await refresh(); $("onboard").classList.add("hidden"); await showBriefing(); });
api.onOpenBriefing(() => { if (state && state.onboarded) void showBriefing(); });
api.onOpenConversation(async (id) => { $("onboard").classList.add("hidden"); await refresh(); await openConversation(id); });
api.onProgress((t) => { if (!$("onboard").classList.contains("hidden")) $("ob-progress").textContent = t; });
const renderPersona = serialized(async () => {
  const st = await api.personaStatus();
  const box = $("persona-packs");
  box.textContent = "";
  const recs = new Map((await api.onboardRecommend()).map((r) => [r.packId, r]));
  for (const p of st.packs) {
    const r = recs.get(p.id) || { packId: p.id, name: p.name, description: p.description, score: 0, recommended: false, reasons: [], agents: [] };
    box.appendChild(packCard(r, st.selected.includes(p.id)));
  }
  for (const e of st.errors) { const d = document.createElement("div"); d.className = "msg msg-err"; d.textContent = `팩 파일 오류: ${e.file.split("\\").pop()}: ${e.message}`; box.appendChild(d); }
  renderPlacements($("persona-placements"), st.placements);
});
$("conn-kind").addEventListener("change", syncConnForm);
$("conn-add").addEventListener("click", async () => {
  const k = $("conn-kind").value;
  $("conn-msg").textContent = "연결하는 중…";
  $("conn-msg").className = "msg";
  const r = await api.connectorConnect({ kind: k, name: $("conn-name").value, baseUrl: $("conn-base").value, flavor: $("conn-flavor").value, email: $("conn-email").value, token: $("conn-token").value, fileKeys: $("conn-files").value });
  $("conn-msg").textContent = r.ok ? "연결했습니다" : r.error || "연결하지 못했습니다";
  $("conn-msg").className = r.ok ? "msg" : "msg msg-err";
  if (r.ok) $("conn-token").value = "";
  await refresh();
  await renderConnectors();
});
$("conn-oauth").addEventListener("click", async () => {
  $("conn-msg").textContent = "브라우저에서 로그인하세요…";
  $("conn-msg").className = "msg";
  const r = await api.connectorOAuth({ clientId: $("conn-cid").value, clientSecret: $("conn-csecret").value, displayName: $("conn-display").value });
  $("conn-msg").textContent = r.ok ? "연결했습니다" : r.error || "연결하지 못했습니다";
  $("conn-msg").className = r.ok ? "msg" : "msg msg-err";
  if (r.ok) $("conn-csecret").value = "";
  await refresh();
  await renderConnectors();
});
syncConnForm();
$("persona-apply").addEventListener("click", async () => {
  const ids = [...document.querySelectorAll("#persona-packs input:checked")].map((c) => c.value);
  renderPlacements($("persona-placements"), await api.onboardApply(ids));
  $("persona-msg").textContent = "적용했습니다. 브리핑에 새 관점이 바로 반영됩니다.";
  await refresh();
});
$("dg-add").addEventListener("click", async () => {
  const r = await api.delegationCreate({ name: $("dg-name").value, rootId: $("dg-root").value, rel: $("dg-rel").value, instruction: $("dg-instr").value, weekday: Number($("dg-day").value), time: $("dg-time").value });
  $("dg-msg").textContent = r.ok ? "" : r.message || "";
  $("dg-msg").className = r.ok ? "msg" : "msg msg-err";
  if (r.ok) { $("dg-name").value = ""; $("dg-instr").value = ""; $("dg-rel").value = ""; }
  await renderInbox();
});
$("brain-select").addEventListener("change", () => void chooseBrain($("brain-select").value));
$("ob-brain").addEventListener("change", async () => { await chooseBrain($("ob-brain").value); await obLogin(); });
$("brain-login").addEventListener("click", () => void brainLogin());
$("ob-brain-login").addEventListener("click", () => void brainLogin());
$("me-save").addEventListener("click", async () => { await api.setMe($("me-input").value); toast("저장했습니다. 다음 브리핑부터 내 일만 보입니다."); await refresh(); });
$("open-setup").addEventListener("click", () => showSetup(true));
$("close-setup").addEventListener("click", () => showSetup(false));
$("add-folder").addEventListener("click", async () => {
  const r = await api.addFolder();
  $("grant-msg").textContent = r.ok ? "" : r.message || "";
  $("grant-msg").className = r.ok ? "msg" : "msg msg-err";
  await refresh();
});
$("add-exclude").addEventListener("click", async () => {
  const v = $("exclude-input").value.trim();
  if (!v) return;
  await api.addExclude(v, "dir");
  $("exclude-input").value = "";
  await refresh();
});

(async () => {
  await refresh();
  if (!state.onboarded) { await showOnboard(); window.__ready = true; return; }
  if (state.grants.length === 0) { showSetup(true); window.__ready = true; return; }
  // 저장된 브리핑이 있으면 그것부터 보여 준다(새로 만들지 않는다)
  const hasB = await api.briefing();
  if (hasB) await showBriefing();
  else if (state.conversations.length > 0) await openConversation(state.conversations[0].id);
  else await startConversation();
  window.__ready = true;
})();
