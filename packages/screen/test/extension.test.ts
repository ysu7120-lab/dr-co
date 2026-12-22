import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { EXTENSION_ID } from "../src/index.js";
import { REPO } from "./helpers.js";

const dir = join(REPO, "packages", "screen", "extension");
const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
const bg = readFileSync(join(dir, "background.js"), "utf8");

describe("기준 2: 확장은 사용자가 부르지 않으면 아무것도 보내지 않는다 (구조로 보장)", () => {
  it("권한: activeTab(누른 탭만)·scripting·nativeMessaging·contextMenus 뿐이다. 모든 사이트 권한·탭 목록·방문 기록·네트워크 감시가 없다", () => {
    expect([...manifest.permissions].sort()).toEqual(["activeTab", "contextMenus", "nativeMessaging", "scripting"]);
    for (const k of ["host_permissions", "optional_host_permissions", "content_scripts", "externally_connectable", "web_accessible_resources", "optional_permissions"]) expect(manifest[k], k).toBeUndefined();
    for (const bad of ["tabs", "history", "webNavigation", "webRequest", "cookies", "bookmarks", "downloads", "clipboardRead", "<all_urls>", "storage"]) expect(manifest.permissions).not.toContain(bad);
    expect(manifest.manifest_version).toBe(3);
  });

  it("확장 id 는 key 에서 정해진 고정값이고 네이티브 호스트 허용 출처와 같다", () => {
    const der = Buffer.from(manifest.key, "base64");
    const id = [...createHash("sha256").update(der).digest().subarray(0, 16)].map((b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15))).join("");
    expect(id).toBe(EXTENSION_ID);
  });

  it("배경 스크립트는 사용자 동작(도구 모음 단추·단축키·우클릭 메뉴)에만 반응하고, 스스로 돌거나 네트워크를 쓰지 않는다", () => {
    const code = bg.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n"); // 설명 주석은 뺀다
    for (const forbidden of ["setInterval", "tabs.onUpdated", "tabs.onActivated", "webNavigation", "webRequest", "fetch(", "XMLHttpRequest", "WebSocket", "chrome.history", "chrome.cookies", "chrome.alarms", "chrome.storage", "onMessageExternal", "runtime.onMessage"]) expect(code, forbidden).not.toContain(forbidden);
    const listeners = [...code.matchAll(/chrome\.([a-zA-Z.]+)\.addListener/g)].map((m) => m[1]).sort();
    expect(listeners).toEqual(["action.onClicked", "commands.onCommand", "contextMenus.onClicked", "runtime.onInstalled"]);
  });

  /** 가짜 chrome 으로 배경 스크립트를 돌려 본다 */
  function run() {
    const calls: { fn: string; args: unknown[] }[] = [];
    const listeners: Record<string, (...a: any[]) => any> = {};
    const reg = (name: string) => ({ addListener: (f: (...a: any[]) => any) => { listeners[name] = f; } });
    const chrome = {
      runtime: { onInstalled: reg("runtime.onInstalled"), sendNativeMessage: async (...args: unknown[]) => { calls.push({ fn: "sendNativeMessage", args }); return { ok: true }; } },
      contextMenus: { create: (...args: unknown[]) => calls.push({ fn: "contextMenus.create", args }), onClicked: reg("contextMenus.onClicked") },
      action: { onClicked: reg("action.onClicked"), setBadgeText: async (...args: unknown[]) => { calls.push({ fn: "setBadgeText", args }); } },
      commands: { onCommand: reg("commands.onCommand") },
      tabs: { query: async () => [{ id: 7 }] },
      scripting: { executeScript: async (...args: unknown[]) => { calls.push({ fn: "executeScript", args }); return [{ result: { url: "https://example.com/a", title: "T", selection: "S", body: "B" } }]; } },
    };
    const ctx: Record<string, unknown> = { chrome, setTimeout: () => 0, globalThis: undefined };
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(bg, ctx);
    return { calls, listeners, ctx };
  }

  it("아무도 누르지 않으면 페이지를 읽지도, 앱으로 보내지도 않는다. 누르면 그 탭만 읽어 한 번 보낸다", async () => {
    const { calls, listeners } = run();
    expect(calls.filter((c) => c.fn === "executeScript" || c.fn === "sendNativeMessage")).toEqual([]);
    await listeners["action.onClicked"]!({ id: 7 });
    const ex = calls.filter((c) => c.fn === "executeScript");
    const sent = calls.filter((c) => c.fn === "sendNativeMessage");
    expect(ex.length).toBe(1);
    expect((ex[0]!.args[0] as { target: { tabId: number } }).target.tabId).toBe(7);
    expect(sent.length).toBe(1);
    expect(sent[0]!.args[0]).toBe("com.drco.bridge");
    expect(sent[0]!.args[1]).toEqual({ type: "context", url: "https://example.com/a", title: "T", selection: "S", body: "B" });
  });

  it("우클릭 메뉴·단축키도 누른 탭 하나만 읽고, 다른 메뉴·다른 단축키는 무시한다", async () => {
    const r1 = run();
    await r1.listeners["contextMenus.onClicked"]!({ menuItemId: "other" }, { id: 1 });
    await r1.listeners["commands.onCommand"]!("other-command");
    expect(r1.calls.filter((c) => c.fn === "executeScript").length).toBe(0);
    await r1.listeners["contextMenus.onClicked"]!({ menuItemId: "drco-ask" }, { id: 9 });
    expect(r1.calls.filter((c) => c.fn === "sendNativeMessage").length).toBe(1);
    await r1.listeners["commands.onCommand"]!("ask-drco");
    expect(r1.calls.filter((c) => c.fn === "sendNativeMessage").length).toBe(2);
    expect(r1.calls.some((c) => c.fn === "contextMenus.create")).toBe(false);
    r1.listeners["runtime.onInstalled"]!();
    expect(r1.calls.some((c) => c.fn === "contextMenus.create")).toBe(true);
  });

  it("페이지에서 읽는 함수는 주소·제목·선택 영역·본문만, 길이를 잘라서 돌려준다", () => {
    const { ctx } = run();
    const snap = vm.runInContext("pageSnapshot", ctx as vm.Context) as () => Record<string, string>;
    const sandbox = { getSelection: () => ({ toString: () => "가".repeat(30_000) }), document: { body: { innerText: "나".repeat(30_000) }, title: "제목" }, location: { href: "https://x.test/p" } };
    const out = vm.runInNewContext(`(${snap.toString()})()`, sandbox) as Record<string, string>;
    expect(Object.keys(out).sort()).toEqual(["body", "selection", "title", "url"]);
    expect(out.selection!.length).toBe(20_000);
    expect(out.body!.length).toBe(20_000);
  });
});
