// Dr.Co 컨텍스트 확장(MV3). 이 확장은 사용자가 직접 부를 때만 동작한다.
//  - 상시 켜져 있는 콘텐츠 스크립트가 없고, 모든 사이트에 대한 권한(host_permissions)도 없다.
//  - 페이지를 읽는 권한은 사용자가 도구 모음 단추·단축키·우클릭 메뉴를 누른 순간 그 탭에만 브라우저가 준다(activeTab).
//  - 탭 목록·방문 기록·네트워크 요청을 보지 않는다(tabs, history, webRequest, webNavigation 권한이 없다).
const HOST = "com.drco.bridge";
const MENU_ID = "drco-ask";

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: MENU_ID, title: "Dr.Co 에게 묻기", contexts: ["page", "selection"] });
});

function pageSnapshot() {
  const sel = String(globalThis.getSelection ? globalThis.getSelection().toString() : "");
  const body = document.body ? String(document.body.innerText || "") : "";
  return { url: location.href, title: document.title, selection: sel.slice(0, 20000), body: body.slice(0, 20000) };
}

async function ask(tab) {
  if (!tab || tab.id === undefined) return;
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: pageSnapshot });
    const res = await chrome.runtime.sendNativeMessage(HOST, { type: "context", ...r.result });
    await chrome.action.setBadgeText({ tabId: tab.id, text: res && res.ok ? "OK" : "!" });
  } catch (e) {
    await chrome.action.setBadgeText({ tabId: tab.id, text: "!" });
  }
  setTimeout(() => chrome.action.setBadgeText({ tabId: tab.id, text: "" }), 3000);
}

chrome.action.onClicked.addListener((tab) => ask(tab));
chrome.contextMenus.onClicked.addListener((info, tab) => (info.menuItemId === MENU_ID ? ask(tab) : undefined));
chrome.commands.onCommand.addListener(async (cmd) => {
  if (cmd !== "ask-drco") return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return ask(tab);
});
