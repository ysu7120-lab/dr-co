"use strict";
const api = window.drcoOverlay;
const $ = (id) => document.getElementById(id);
let current = 0;
let busy = false;

function reset(v) {
  current = v.id;
  busy = false;
  $("q").value = "";
  $("q").disabled = false;
  for (const id of ["progress", "answer", "foot"]) $(id).classList.add("hidden");
  $("answer").textContent = "";
  const chips = $("chips");
  chips.textContent = "";
  if (!v.hasContext) {
    const c = document.createElement("span");
    c.className = "chip none";
    c.textContent = "전달된 화면 정보 없음";
    chips.appendChild(c);
  }
  for (const t of v.chips) {
    const c = document.createElement("span");
    c.className = "chip";
    c.textContent = t;
    chips.appendChild(c);
  }
  $("q").focus();
  // 화면에 실제로 그려진 뒤 알린다(오버레이가 뜨는 시간을 재는 데 쓴다)
  requestAnimationFrame(() => requestAnimationFrame(() => api.painted(v.id)));
}

api.onShow(reset);
api.onEvent(({ id, event: e }) => {
  if (id !== current) return; // 지난 호출의 답은 버린다
  if (e.type === "progress") {
    $("progress").classList.remove("hidden");
    $("progress").textContent = e.text;
  } else if (e.type === "final") {
    busy = false;
    $("q").disabled = false;
    $("progress").classList.add("hidden");
    $("answer").classList.remove("hidden");
    $("answer").textContent = e.message.text;
    $("foot").classList.remove("hidden");
  } else if (e.type === "error") {
    busy = false;
    $("q").disabled = false;
    $("progress").classList.add("hidden");
    $("answer").classList.remove("hidden");
    $("answer").textContent = "오류: " + e.message;
  }
});
$("form").addEventListener("submit", (ev) => {
  ev.preventDefault();
  const t = $("q").value.trim();
  if (!t || busy) return;
  busy = true;
  $("q").disabled = true;
  $("progress").classList.remove("hidden");
  $("progress").textContent = "생각하는 중…";
  $("answer").classList.add("hidden");
  api.ask(t);
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape") { if (busy) api.cancel(); api.hide(); } });
$("open").addEventListener("click", () => api.openInApp());
