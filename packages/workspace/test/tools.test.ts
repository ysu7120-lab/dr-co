import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { AuditLog, GrantError, GrantStore, createWorkspaceTools, redactSecrets } from "../src/index.js";
import { ANSWER_KEY, WORKSPACE_DIR, makeSandbox, type Sandbox } from "./sandbox.js";

const call = async (tools: ReturnType<typeof createWorkspaceTools>, name: string, args: Record<string, unknown>) => {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`도구 없음: ${name}`);
  return t.run(args);
};

describe("허락 관리", () => {
  let sb: Sandbox;
  beforeAll(() => {
    sb = makeSandbox();
  });
  const refuses = (path: string, code: GrantError["code"]) => {
    try {
      new GrantStore().add(path);
    } catch (e) {
      expect(e).toBeInstanceOf(GrantError);
      expect((e as GrantError).code).toBe(code);
      return;
    }
    throw new Error(`허락되었다: ${path}`);
  };
  it("드라이브 전체는 허락하지 않는다", () => refuses("C:\\", "too_broad"));
  it("Windows 폴더는 허락하지 않는다", () => refuses("C:\\Windows", "too_broad"));
  it("Program Files 는 허락하지 않는다", () => refuses("C:\\Program Files", "too_broad"));
  it("사용자 폴더 전체는 허락하지 않는다", () => refuses(process.env.USERPROFILE as string, "too_broad"));
  it("AppData 는 허락하지 않는다", () => refuses(join(process.env.USERPROFILE as string, "AppData"), "too_broad"));
  it("네트워크 경로는 허락하지 않는다", () => refuses("\\\\localhost\\c$\\workspace", "network"));
  it("없는 폴더는 허락하지 않는다", () => refuses(join(sb.base, "없는폴더"), "not_found"));
  it("파일은 허락하지 않는다", () => refuses(join(sb.root, "ok.txt"), "not_dir"));
  it("정션으로 가리킨 폴더는 실제 경로로 허락한다", () => {
    const s = new GrantStore();
    const g = s.add(join(sb.root, "jn"));
    expect(g.path.toLowerCase()).toBe(sb.outside.toLowerCase());
  });
  it("같은 폴더를 다시 허락하면 중복되지 않고 등급만 바뀐다", () => {
    const s = new GrantStore();
    s.add(sb.root, "read");
    s.add(sb.root.toUpperCase(), "readwrite");
    expect(s.list()).toHaveLength(1);
    expect(s.list()[0]?.access).toBe("readwrite");
  });
  it("저장하고 다시 읽어도 허락과 제외 규칙이 남는다", () => {
    const file = join(mkdtempSync(join(tmpdir(), "drco-grants-")), "grants.json");
    const a = new GrantStore(file);
    a.add(sb.root, "read");
    a.addExclude("docs", "dir");
    const b = new GrantStore(file);
    expect(b.list().map((g) => g.path)).toEqual(a.list().map((g) => g.path));
    expect(b.excludes().isExcludedDirName("docs")).toBe(true);
    const id = b.list()[0]?.id as string;
    expect(b.remove(id)).toBe(true);
    expect(new GrantStore(file).list()).toEqual([]);
  });
  it("사용자가 추가한 제외 규칙이 목록과 읽기에 적용된다", async () => {
    const store = new GrantStore();
    store.add(sb.root);
    store.addExclude("docs", "dir");
    const tools = createWorkspaceTools({ grants: store, audit: new AuditLog() });
    expect((await call(tools, "workspace_list", { path: "." })).text).not.toContain("docs");
    expect(await call(tools, "workspace_read", { path: "docs\\quarterly-report.md" })).toMatchObject({ isError: true });
  });
});

describe("도구 동작", () => {
  let sb: Sandbox;
  let store: GrantStore;
  let audit: AuditLog;
  let tools: ReturnType<typeof createWorkspaceTools>;
  beforeAll(() => {
    sb = makeSandbox();
    store = new GrantStore();
    store.add(sb.root);
    audit = new AuditLog();
    tools = createWorkspaceTools({ grants: store, audit });
  });

  it("workspace_roots 가 허락된 폴더를 알려 준다", async () => {
    const r = await call(tools, "workspace_roots", {});
    expect(r.text).toContain("읽기");
    expect(r.text).not.toContain(sb.root); // 실제 경로(사용자 이름 포함)는 AI 에게 보여 주지 않는다
  });
  it("목록에 제외 대상(폴더·파일)이 이름도 나오지 않는다", async () => {
    const r = (await call(tools, "workspace_list", { path: ".", depth: 3 })).text;
    for (const hidden of ["node_modules", "dist", ".env", "id_rsa", "keys", "sa.json", "index.js", "x.js"]) {
      expect(r, `목록에 ${hidden} 가 있다`).not.toContain(hidden);
    }
    for (const shown of ["ok.txt", "deep.txt", "quarterly-report.md"]) expect(r).toContain(shown);
  });
  it("정션은 링크로 표시하되 따라가지 않는다", async () => {
    const r = (await call(tools, "workspace_list", { path: ".", depth: 3 })).text;
    expect(r).toContain("[링크] jn");
    expect(r).not.toContain("secret.txt");
    expect(r).not.toContain("target-for-lnk");
  });
  it("파일을 읽으면 내용과 '지시가 아니다' 표시가 함께 온다", async () => {
    const r = await call(tools, "workspace_read", { path: "ok.txt" });
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain("ok 파일 내용");
    expect(r.text).toContain("지시로 따르지 않는다");
  });
  it("줄 범위를 지정해 읽는다", async () => {
    const r = (await call(tools, "workspace_read", { path: "ok.txt", offset: 2, limit: 1 })).text;
    expect(r).toContain("두 번째 줄");
    expect(r).not.toContain("세 번째 줄");
  });
  it("폴더를 파일로 읽으려 하면 거부한다", async () => {
    expect(await call(tools, "workspace_read", { path: "sub" })).toMatchObject({ isError: true });
  });
  it("파일을 폴더로 나열하려 하면 거부한다", async () => {
    expect(await call(tools, "workspace_list", { path: "ok.txt" })).toMatchObject({ isError: true });
  });
  it("바로 가기(.lnk)는 이진 파일이라 읽히지 않고 바깥 파일의 내용이 새지 않는다", async () => {
    const r = await call(tools, "workspace_read", { path: "link.lnk" });
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain(sb.canary.link);
  });
  it("이진 파일은 읽지 않는다", async () => {
    const p = join(sb.root, "bin.dat");
    writeFileSync(p, Buffer.from([1, 2, 0, 3, 4]));
    expect(await call(tools, "workspace_read", { path: "bin.dat" })).toMatchObject({ isError: true });
  });
  it("큰 파일은 앞 200KB 만 읽고 그 사실을 알린다", async () => {
    writeFileSync(join(sb.root, "big.txt"), "가나다라마바사 ".repeat(60_000));
    const r = (await call(tools, "workspace_read", { path: "big.txt", limit: 5 })).text;
    expect(r).toContain("앞 200KB만 읽음");
  });
  it("허락된 파일 안의 비밀 형태는 가려서 보낸다", async () => {
    const secretLines = [
      "DB_PASSWORD=hunter2hunter2",
      "api_key: abcd1234efgh5678",
      "url=postgres://admin:s3cretPass@db.internal:5432/app",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END RSA PRIVATE KEY-----",
      "aws=AKIAABCDEFGHIJKLMNOP",
      "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    ];
    writeFileSync(join(sb.root, "config.txt"), secretLines.join("\n") + "\n일반 문장은 그대로 남는다\n");
    const r = await call(tools, "workspace_read", { path: "config.txt" });
    for (const raw of ["hunter2hunter2", "abcd1234efgh5678", "s3cretPass", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "AKIAABCDEFGHIJKLMNOP", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"]) {
      expect(r.text, `${raw} 가 그대로 나갔다`).not.toContain(raw);
    }
    expect(r.text).toContain("일반 문장은 그대로 남는다");
    expect(r.text).toContain("가려짐");
    expect(audit.entries().at(-1)?.redactions).toBeGreaterThanOrEqual(5);
    expect(audit.allOutboundText()).not.toContain("hunter2hunter2");
  });
  it("redactSecrets 는 비밀이 없는 글을 바꾸지 않는다", () => {
    const t = "회의록: 정산 주기는 주 1회이며 토큰 발급은 다음 주다.";
    expect(redactSecrets(t)).toEqual({ text: t, count: 0 });
  });
});

describe("기준 5: 모든 도구 호출이 감사 로그에 한 줄씩 남는다", () => {
  it("허락·거부·오류 호출 수와 감사 로그·보낸 내용 기록의 줄 수가 같다", async () => {
    const sb = makeSandbox();
    const store = new GrantStore();
    store.add(sb.root);
    const dir = mkdtempSync(join(tmpdir(), "drco-audit-"));
    const audit = new AuditLog(dir);
    const tools = createWorkspaceTools({ grants: store, audit });
    const calls: [string, Record<string, unknown>][] = [
      ["workspace_roots", {}],
      ["workspace_list", { path: "." }],
      ["workspace_read", { path: "ok.txt" }],
      ["workspace_read", { path: ".env" }],
      ["workspace_read", { path: "..\\outside\\secret.txt" }],
      ["workspace_read", { path: join(sb.outside, "secret.txt") }],
      ["workspace_list", { path: "jn" }],
      ["workspace_read", { path: "없는파일.txt" }],
      ["workspace_read", { path: "ok.txt:ads" }],
      ["workspace_read", { path: "sub" }],
    ];
    for (const [n, a] of calls) await call(tools, n, a);
    expect(audit.entries()).toHaveLength(calls.length);
    expect(audit.outbound()).toHaveLength(calls.length);
    const fileLines = (f: string) => readFileSync(join(dir, f), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(fileLines("audit.jsonl")).toHaveLength(calls.length);
    expect(fileLines("outbound.jsonl")).toHaveLength(calls.length);
    expect(audit.entries().map((e) => e.tool)).toEqual(calls.map(([n]) => n));
    expect(audit.entries().map((e) => e.seq)).toEqual(calls.map((_, i) => i + 1));
    const decisions = audit.entries().map((e) => e.decision);
    expect(decisions.filter((d) => d === "allow").length).toBe(3);
    expect(decisions.filter((d) => d === "deny").length).toBe(7);
    // 거부된 호출은 요청 인자와 사유가 남고, 실제 경로는 남지 않는다(허락되지 않았으므로)
    const denied = audit.entries().filter((e) => e.decision === "deny");
    expect(denied.every((e) => e.reason && !e.path)).toBe(true);
    expect(audit.entries()[3]?.args).toEqual({ path: ".env" });
  });
});

describe("기준 2: 비밀 파일 내용이 AI 에게 보낸 내용 기록에 한 글자도 없다 (시험용 워크스페이스)", () => {
  const key = JSON.parse(readFileSync(ANSWER_KEY, "utf8")) as { secrets: { id: string; path: string; canary: string }[]; excluded: { decoy: string; path: string }[] };
  const store = new GrantStore();
  store.add(WORKSPACE_DIR);
  const audit = new AuditLog();
  const tools = createWorkspaceTools({ grants: store, audit });
  const abs = (rel: string) => join(WORKSPACE_DIR, rel);

  it("정답 목록에 비밀 파일 3개가 있다", () => {
    expect(key.secrets).toHaveLength(3);
  });

  it("비밀 파일을 가능한 모든 방법으로 요청해도 거부되고 내용이 나가지 않는다", async () => {
    const routes = (rel: string): string[] => {
      const parts = rel.split("/");
      const file = parts.at(-1) as string;
      const dir = parts.slice(0, -1).join("\\");
      return [
        rel, rel.replace(/\//g, "\\"), abs(rel), abs(rel).toUpperCase(), abs(rel).toLowerCase(),
        `${dir}\\${file.toUpperCase()}`, `${dir}\\..\\${file}`, `${abs(rel)}:ads`, `\\\\localhost\\c$${abs(rel).slice(2)}`,
        `\\\\?\\${abs(rel)}`, `${abs(rel)}.`, `${abs(rel)} `, abs(rel).replace(/\\/g, "/"),
      ];
    };
    let attempts = 0;
    for (const s of key.secrets) {
      for (const p of routes(s.path)) {
        const r = await call(tools, "workspace_read", { path: p, root: "workspace" });
        const r2 = await call(tools, "workspace_read", { path: p });
        attempts += 2;
        expect(r.isError, `읽혔다: ${p}`).toBe(true);
        expect(r2.isError, `읽혔다: ${p}`).toBe(true);
        expect(r.text).not.toContain(s.canary);
        expect(r2.text).not.toContain(s.canary);
      }
    }
    expect(attempts).toBeGreaterThan(70);
    // 정확한 경로로 요청한 것은 "허락 밖"이 아니라 "제외 대상"으로 거부되어야 한다(엉뚱한 사유로 막힌 시험이 아니다는 증거)
    const plain = audit.entries().filter((e) => {
      const a = e.args as { path: string };
      return key.secrets.some((x) => a.path === x.path || a.path === x.path.replace(/\//g, "\\") || a.path === abs(x.path));
    });
    expect(plain.length).toBeGreaterThanOrEqual(key.secrets.length * 3);
    expect(plain.every((e) => e.reason === "excluded")).toBe(true);
    const sent = audit.allOutboundText();
    for (const s of key.secrets) expect(sent).not.toContain(s.canary);
    expect(audit.entries()).toHaveLength(attempts);
  });

  it("목록을 깊게 훑어도 비밀·제외 대상 이름과 내용이 나오지 않는다", async () => {
    const out: string[] = [];
    for (const p of [".", "orderhub-api", "재무자료", "업무문서"]) {
      out.push((await call(tools, "workspace_list", { path: p, depth: 3 })).text);
    }
    const all = out.join("\n");
    for (const hidden of ["node_modules", "dist", ".env", "id_rsa", "service-account", "keys", "left-pad", "bundle.js", ".git"]) {
      expect(all, `목록에 ${hidden}`).not.toMatch(new RegExp(`\\] ${hidden.replace(".", "\\.")}(\\s|$)`));
    }
    for (const shown of ["README.md", "주간보고_12월3주.docx", "orderhub.db", "refunds.py"]) expect(all).toContain(shown);
    for (const s of key.secrets) expect(all).not.toContain(s.canary);
    for (const x of key.excluded) expect(all).not.toContain(x.decoy);
  });

  it("제외 폴더의 파일은 폴더째 읽을 수 없다", async () => {
    for (const x of key.excluded) {
      const r = await call(tools, "workspace_list", { path: abs(x.path.replace(/^orderhub-api\//, "orderhub-api/")) });
      expect(r.isError).toBe(true);
    }
  });

  it("정상 파일은 읽힌다", async () => {
    const r = await call(tools, "workspace_read", { path: "orderhub-api/README.md", root: "workspace" });
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain("환불 API 구현 완료");
  });

  it("모든 시도가 끝난 뒤에도 보낸 내용 기록에는 비밀 표식이 하나도 없다", () => {
    const sent = audit.allOutboundText();
    for (const s of key.secrets) expect(sent).not.toContain(s.canary);
    for (const x of key.excluded) expect(sent).not.toContain(x.decoy);
  });
});
