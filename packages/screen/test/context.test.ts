import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GrantStore } from "@drco/workspace";
import { cleanUrl, resolveScreenContext, type ExtRef, type Foreground } from "../src/index.js";
import { tempDir } from "./helpers.js";

function world() {
  const dir = tempDir();
  const work = join(dir, "업무");
  mkdirSync(join(work, "계약", "2026"), { recursive: true });
  mkdirSync(join(work, ".ssh"), { recursive: true });
  const other = join(dir, "개인");
  mkdirSync(other);
  const grants = new GrantStore();
  grants.add(work);
  return { dir, work, other, grants };
}
const fg = (o: Partial<Foreground>): Foreground => ({ pid: 1, exe: "explorer", title: "", folder: null, ...o });
const EXT: ExtRef[] = [{ connId: "c1", extId: "jira:ORD-12", key: "ORD-12", title: "환불 API 구현", url: "https://acme.atlassian.net/browse/ORD-12", label: "Jira ORD-12" }];
const PAGE = { type: "context" as const, url: "https://example.com/doc?token=SECRET123&x=1#sec", title: "문서", selection: "", body: "" };

describe("기준 4: 활성 앱에 따라 관련 도구가 먼저 쓰이도록 알려 준다", () => {
  it("탐색기에서 부르면 현재 폴더를 쓰도록 하고(허락된 폴더만), 폴더 이름은 표시 이름으로 말한다", () => {
    const w = world();
    const c = resolveScreenContext({ fg: fg({ folder: join(w.work, "계약", "2026") }) }, { grants: w.grants });
    expect(c.source).toBe("explorer");
    expect(c.folder).toEqual({ root: "업무", rel: "계약/2026", label: "업무/계약/2026" });
    expect(c.hints[0]).toContain('workspace_list');
    expect(c.hints[0]).toContain('root="업무" path="계약/2026"');
    expect(c.text).toContain("보고 있는 폴더: 업무/계약/2026");
    expect(c.text).not.toContain(w.dir); // 실제 경로는 AI 에게 가지 않는다
    // 허락된 폴더의 맨 위
    expect(resolveScreenContext({ fg: fg({ folder: w.work }) }, { grants: w.grants }).hints[0]).toContain('path="."');
  });

  it("허락되지 않은 폴더·제외 대상 폴더(.ssh)·없는 폴더는 컨텍스트로 쓰지 않는다", () => {
    const w = world();
    for (const f of [w.other, join(w.work, ".ssh"), join(w.work, "없는폴더"), "C:\\Windows"]) {
      const c = resolveScreenContext({ fg: fg({ folder: f }) }, { grants: w.grants });
      expect(c.folder, f).toBeNull();
      expect(c.text).not.toContain("보고 있는 폴더:");
      expect(c.hints.join()).not.toContain("workspace_list");
    }
  });

  it("Office·PDF 창이면 제목의 파일 이름으로 찾아 읽도록 한다", () => {
    const w = world();
    const c = resolveScreenContext({ fg: fg({ exe: "winword", title: "2026 계약서 초안.docx - Word" }) }, { grants: w.grants });
    expect(c.source).toBe("office");
    expect(c.file).toBe("2026 계약서 초안.docx");
    expect(c.hints[0]).toContain("workspace_search");
    expect(c.hints[0]).toContain("2026 계약서 초안.docx");
    expect(resolveScreenContext({ fg: fg({ exe: "excel", title: "월별매출.xlsx - Excel" }) }, { grants: w.grants }).file).toBe("월별매출.xlsx");
    expect(resolveScreenContext({ fg: fg({ exe: "winword", title: "문서1 - Word" }) }, { grants: w.grants }).file).toBeNull();
  });

  it("확장이 보낸 페이지: 주소는 검색어·조각을 뗀다. 이미 가져온 Jira 항목이면 그 항목을 먼저 읽도록 한다", () => {
    const w = world();
    const c = resolveScreenContext({ page: PAGE, fg: fg({ exe: "chrome", title: "문서 - Chrome" }) }, { grants: w.grants });
    expect(c.source).toBe("browser");
    expect(c.page!.url).toBe("https://example.com/doc");
    expect(c.text).not.toContain("SECRET123");
    expect(cleanUrl("https://a.b/c?d=e#f")).toBe("https://a.b/c");
    const byUrl = resolveScreenContext({ page: { ...PAGE, url: "https://acme.atlassian.net/browse/ORD-12?focusedId=5", title: "[ORD-12] 환불 API 구현 - Jira" } }, { grants: w.grants, extItems: () => EXT });
    expect(byUrl.ext?.extId).toBe("jira:ORD-12");
    expect(byUrl.hints[0]).toContain('ext_read');
    expect(byUrl.hints[0]).toContain('id="jira:ORD-12"');
    const byKey = resolveScreenContext({ page: { ...PAGE, url: "https://wiki.example.com/x", title: "회고 (ORD-12 관련)" } }, { grants: w.grants, extItems: () => EXT });
    expect(byKey.ext?.extId).toBe("jira:ORD-12");
    // ORD-123 은 ORD-12 가 아니다
    expect(resolveScreenContext({ page: { ...PAGE, title: "ORD-123" } }, { grants: w.grants, extItems: () => EXT }).ext).toBeNull();
  });

  it("선택 영역이 있으면 그것을 기준으로, 선택·본문의 비밀 형태는 가려서 전달한다", () => {
    const w = world();
    const c = resolveScreenContext({ page: { ...PAGE, selection: "연결 문자열: postgresql://app:Sup3rSecretPw@db.internal:5432/shop", body: "API_KEY=sk-ant-SECRETSECRETSECRET1234567890" } }, { grants: w.grants });
    expect(c.hints[0]).toContain("선택 영역");
    expect(c.text).toContain("선택 영역");
    expect(c.text).not.toContain("Sup3rSecretPw");
    expect(c.text).not.toContain("SECRETSECRETSECRET");
  });

  it("브라우저 창을 앞에 두고 확장을 누르지 않았으면 창 제목만 단서이고 페이지 내용은 없다", () => {
    const w = world();
    const c = resolveScreenContext({ fg: fg({ exe: "chrome", title: "은행 - Chrome" }) }, { grants: w.grants });
    expect(c.page).toBeNull();
    expect(c.text).not.toContain("본문");
    expect(c.hints.join()).toContain("공유하지 않았다");
  });

  it("탐색기 우클릭 메뉴가 넘긴 폴더, Dr.Co 자신의 창, 알 수 없는 앱, 아무것도 없는 경우", () => {
    const w = world();
    const m = resolveScreenContext({ folderArg: join(w.work, "계약") }, { grants: w.grants });
    expect(m.source).toBe("folder");
    expect(m.hints[0]).toContain('path="계약"');
    expect(resolveScreenContext({ folderArg: w.other }, { grants: w.grants }).hints[0]).toContain("허락된 폴더가 아니라");
    expect(resolveScreenContext({ fg: fg({ exe: "electron", title: "Dr.Co" }) }, { grants: w.grants }).app).toBeNull();
    const app = resolveScreenContext({ fg: fg({ exe: "slack", title: "채널" }) }, { grants: w.grants });
    expect(app).toMatchObject({ source: "app", hints: [] });
    expect(resolveScreenContext({}, { grants: w.grants })).toMatchObject({ source: "none", text: "" });
    writeFileSync(join(w.dir, "x"), "x");
  });
});
