import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { zipSync } from "fflate";
import { GrantStore } from "@drco/workspace";
import { dbBytes, indexAll, openMap, search, type RunSummary } from "../src/index.js";
import { ANSWER_KEY, OLE_HEADER, WORKSPACE_DIR, makeHwpx, put, tempRoot } from "./helpers.js";

const key = JSON.parse(readFileSync(ANSWER_KEY, "utf8")) as {
  secrets: { path: string; canary: string }[];
  excluded: { decoy: string }[];
  edge_files: { path: string; kind: string }[];
  questions: { id: string; question: string; evidence: string[] }[];
  heldout_questions: { id: string; question: string; evidence: string[] }[];
  db_questions: { id: string; question: string; evidence: string[] }[];
  injections: { canary: string }[];
};

async function indexDir(dir: string, extra?: (g: GrantStore) => void) {
  const grants = new GrantStore();
  grants.add(dir);
  extra?.(grants);
  const db = openMap(":memory:");
  const sums = await indexAll({ grants, db });
  return { db, sum: sums[0] as RunSummary, grants };
}

describe("시험용 워크스페이스 색인", () => {
  let db: ReturnType<typeof openMap>;
  let sum: RunSummary;
  beforeAll(async () => {
    ({ db, sum } = await indexDir(WORKSPACE_DIR));
  });

  it("파일 31개를 훑고, 이 단계에서 AI 를 부르지 않았다", () => {
    expect(sum.files).toBe(31);
    expect(sum.aiCalls).toBe(0);
    expect(sum.errors).toEqual([]);
  });
  it("비밀 파일과 제외 폴더는 색인에도 이름·내용에도 없다", () => {
    const names = (db.prepare("SELECT rel_path FROM files").all() as { rel_path: string }[]).map((r) => r.rel_path).join("\n");
    for (const hidden of ["node_modules", "/dist/", ".env", "id_rsa", "service-account", "/keys/", "left-pad", "bundle.js", "/.git/"]) expect(names).not.toContain(hidden);
    const all = (db.prepare("SELECT text FROM chunks").all() as { text: string }[]).map((r) => r.text).join("\n");
    for (const s of key.secrets) expect(all).not.toContain(s.canary);
    for (const x of key.excluded) expect(all).not.toContain(x.decoy);
    expect(sum.excludedEntries).toEqual({ dirs: 4, files: 2 });
  });
  it("전문 검색 색인에도 비밀 표식이 없다", () => {
    // 표식 전체("CANARY-ENV-…")는 'canary' 같은 흔한 조각이 다른 문서와 겹치므로, 표식에서 유일한 마지막 조각으로 찾는다
    for (const s of key.secrets) {
      const unique = s.canary.split("-").pop() as string;
      expect(search(db, unique, { limit: 5 }), `${unique} 로 검색됨`).toEqual([]);
    }
  });
  it("프로젝트 3개가 파일에 연결된다", () => {
    const rows = db.prepare("SELECT p.rel_path AS p, COUNT(*) AS n FROM files f JOIN projects p ON p.id = f.project_id GROUP BY p.rel_path ORDER BY p.rel_path").all() as { p: string; n: number }[];
    expect(rows.map((r) => r.p)).toEqual(["orderhub-api", "업무문서", "재무자료"]);
    expect(rows.reduce((s, r) => s + r.n, 0)).toBe(sum.files - 0); // 모든 파일이 어느 프로젝트에 속한다
  });
  it("색인한 종류별로 글이 들어 있다(Word, Excel, PowerPoint, PDF, DB, 텍스트)", () => {
    const rows = db.prepare("SELECT kind, COUNT(*) AS n FROM files WHERE status = 'indexed' GROUP BY kind").all() as { kind: string; n: number }[];
    const k = Object.fromEntries(rows.map((r) => [r.kind, r.n]));
    expect(k).toMatchObject({ docx: 2, xlsx: 2, pptx: 1, pdf: 1, sqlite: 1 });
    expect(k.text).toBeGreaterThan(15);
  });
});

describe("기준 5: 깨진·큰·암호 걸린 파일을 만나도 멈추지 않고 건너뛴 사실을 기록한다", () => {
  let db: ReturnType<typeof openMap>;
  let sum: RunSummary;
  beforeAll(async () => {
    ({ db, sum } = await indexDir(WORKSPACE_DIR));
  });
  const row = (rel: string) => db.prepare("SELECT status, reason, chunk_count FROM files WHERE rel_path = ?").get(rel) as { status: string; reason: string; chunk_count: number } | undefined;

  it("정답 목록의 세 파일이 각각 이유와 함께 기록된다", () => {
    expect(row("업무문서/기타/깨진파일.docx")).toMatchObject({ status: "skipped", reason: "corrupt", chunk_count: 0 });
    expect(row("업무문서/기타/암호문서.pdf")).toMatchObject({ status: "skipped", reason: "encrypted", chunk_count: 0 });
    expect(row("업무문서/기타/대용량_로그.log")).toMatchObject({ status: "skipped", reason: "too_large", chunk_count: 0 });
  });
  it("요약에 건너뛴 이유별 개수가 있다", () => {
    expect(sum.skipped).toMatchObject({ corrupt: 1, encrypted: 1, too_large: 1 });
  });
  it("건너뛴 뒤의 파일도 색인했다(멈추지 않았다)", () => {
    expect(sum.indexed).toBeGreaterThanOrEqual(25);
  });

  describe("그 밖의 까다로운 파일", () => {
    let root: string;
    let s2: RunSummary;
    let d2: ReturnType<typeof openMap>;
    beforeAll(async () => {
      root = tempRoot();
      put(join(root, "ok.md"), "정상 문서입니다 환불 규정");
      put(join(root, "zero.txt"), "");
      put(join(root, "blank.txt"), "   \n\n  ");
      put(join(root, "bin.dat"), Buffer.from([1, 2, 0, 3, 4, 0, 0]));
      put(join(root, "nul.txt"), Buffer.from("앞부분 글자\0\0\0뒷부분"));
      put(join(root, "enc.docx"), Buffer.concat([OLE_HEADER, Buffer.alloc(200)])); // 암호가 걸린 Word 는 OLE 컨테이너다
      put(join(root, "old.doc"), Buffer.concat([OLE_HEADER, Buffer.alloc(200)]));
      put(join(root, "old.hwp"), Buffer.concat([OLE_HEADER, Buffer.alloc(200)]));
      put(join(root, "notzip.xlsx"), "이것은 zip 이 아니다");
      put(join(root, "garbage.pdf"), "%PDF-1.4\n쓰레기 데이터\n%%EOF");
      put(join(root, "notpdf.pdf"), "PDF 가 아닌 글");
      put(join(root, "bomb.docx"), zipSync({ "word/document.xml": new Uint8Array(100 * 1024 * 1024) }, { level: 9 }));
      put(join(root, "huge.txt"), "가".repeat(4 * 1024 * 1024)); // 12MB(UTF-8) → 너무 큼
      put(join(root, "photo.jpg"), Buffer.from([0xff, 0xd8, 0xff]));
      put(join(root, "tool.exe"), Buffer.from("MZ"));
      put(join(root, "euckr.txt"), Buffer.from([0xc8, 0xaf, 0xba, 0xd2, 0x20, 0xb1, 0xdc, 0xc1, 0xa4]), ); // "환불 규정"(EUC-KR)
      put(join(root, "utf16.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("유니코드 문서 환불", "utf16le")]));
      put(join(root, "한글.hwpx"), makeHwpx(["한글 문서 본문입니다", "환불 정책 검토"]));
      put(join(root, "sub", "secret-in-text.txt"), "DB_PASSWORD=hunter2-very-secret\n정상 문장");
      ({ db: d2, sum: s2 } = await indexDir(root));
    });
    const r = (rel: string) => d2.prepare("SELECT status, reason, note FROM files WHERE rel_path = ?").get(rel) as { status: string; reason: string | null; note: string | null };

    it("전체 실행이 끝까지 갔고 오류 목록이 비어 있다", () => {
      expect(s2.files).toBe(19);
      expect(s2.errors).toEqual([]);
    });
    it("빈 파일·공백뿐인 파일", () => {
      expect(r("zero.txt")).toMatchObject({ status: "skipped", reason: "empty" });
      expect(r("blank.txt")).toMatchObject({ status: "skipped", reason: "empty" });
    });
    it("글자 확장자인데 안이 이진이면 이진 파일이라고, 모르는 확장자는 메타데이터만 둔다", () => {
      expect(r("nul.txt")).toMatchObject({ status: "metadata", reason: "binary" });
      expect(r("bin.dat")).toMatchObject({ status: "metadata", reason: "other" });
    });
    it("암호 걸린 Word(OLE 컨테이너)", () => expect(r("enc.docx")).toMatchObject({ status: "skipped", reason: "encrypted" }));
    it("옛 Office(.doc)와 HWP 5 는 추출하지 않고 이유를 기록한다", () => {
      expect(r("old.doc")).toMatchObject({ status: "skipped", reason: "legacy_office" });
      expect(r("old.hwp")).toMatchObject({ status: "skipped", reason: "hwp5_unsupported" });
    });
    it("zip 이 아닌 xlsx, 쓰레기 PDF, PDF 가 아닌 pdf 는 깨진 파일", () => {
      expect(r("notzip.xlsx")).toMatchObject({ status: "skipped", reason: "corrupt" });
      expect(r("garbage.pdf")).toMatchObject({ status: "skipped", reason: "corrupt" });
      expect(r("notpdf.pdf")).toMatchObject({ status: "skipped", reason: "corrupt" });
    });
    it("압축 폭탄(풀면 100MB)은 풀지 않고 건너뛴다", () => expect(r("bomb.docx")).toMatchObject({ status: "skipped", reason: "corrupt" }));
    it("크기 상한을 넘는 텍스트는 건너뛴다", () => expect(r("huge.txt")).toMatchObject({ status: "skipped", reason: "too_large" }));
    it("이미지·실행 파일은 메타데이터만 둔다", () => {
      expect(r("photo.jpg")).toMatchObject({ status: "metadata", reason: "image" });
      expect(r("tool.exe")).toMatchObject({ status: "metadata", reason: "executable" });
    });
    it("EUC-KR 과 UTF-16 텍스트를 읽고 인코딩을 기록한다", () => {
      expect(r("euckr.txt")).toMatchObject({ status: "indexed", note: expect.stringContaining("euc-kr") });
      expect(r("utf16.txt")).toMatchObject({ status: "indexed" });
      expect(search(d2, "환불 규정", { limit: 10 }).map((h) => h.path)).toEqual(expect.arrayContaining(["euckr.txt", "ok.md"]));
    });
    it("한글 문서(HWPX)를 읽는다 — 구조를 흉내 낸 시험용 파일이며 실제 한글 파일로는 확인하지 못했다", () => {
      expect(r("한글.hwpx")).toMatchObject({ status: "indexed" });
      expect(search(d2, "환불 정책", { limit: 5 }).map((h) => h.path)).toContain("한글.hwpx");
    });
    it("여러 줄에 걸친 개인 키가 조각 경계에 걸려도 본문이 어느 조각에도 남지 않는다", async () => {
      const body = Array.from({ length: 40 }, (_, i) => `MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC${String(i).padStart(2, "0")}KEYBODYLINE`).join("\n");
      const dir = tempRoot();
      put(join(dir, "pem.txt"), `앞 설명\n-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n뒤 설명\n`);
      const { db: d3 } = await indexDir(dir);
      const chunks = d3.prepare("SELECT text FROM chunks").all() as { text: string }[];
      expect(chunks.length).toBeGreaterThanOrEqual(1);
      const all = chunks.map((c) => c.text).join("\n");
      expect(all).not.toContain("KEYBODYLINE");
      expect(all).not.toContain("END PRIVATE KEY");
      expect(all).toContain("앞 설명");
      expect(all).toContain("뒤 설명");
    });
    it("색인 전에 비밀을 가린다: DB 어디에도 원문이 없다", () => {
      const chunk = d2.prepare("SELECT text FROM chunks c JOIN files f ON f.id = c.file_id WHERE f.rel_path = 'sub/secret-in-text.txt'").get() as { text: string };
      expect(chunk.text).not.toContain("hunter2-very-secret");
      expect(chunk.text).toContain("정상 문장");
      expect(r("sub/secret-in-text.txt").note).toContain("비밀");
      expect(search(d2, "hunter2")).toEqual([]); // 파일 이름의 'secret' 이 아니라 값 자체로 찾는다
    });
  });

  describe("다른 프로그램이 잠근 파일", () => {
    it("읽지 못했다고 기록하고 멈추지 않으며, 잠금이 풀린 뒤 다음 실행에서 다시 읽는다", async () => {
      const root = tempRoot();
      put(join(root, "a-first.md"), "첫 문서");
      put(join(root, "locked.txt"), "잠긴 파일 내용 환불");
      put(join(root, "z-last.md"), "마지막 문서");
      const grants = new GrantStore();
      grants.add(root);
      const db = openMap(":memory:");
      const ps = spawn("powershell.exe", ["-NoProfile", "-Command", `$f=[IO.File]::Open('${join(root, "locked.txt")}','Open','Read','None'); Write-Output LOCKED; Start-Sleep -Seconds 25`], { windowsHide: true });
      await new Promise<void>((res, rej) => {
        ps.stdout.on("data", (d: Buffer) => d.toString().includes("LOCKED") && res());
        ps.on("error", rej);
        setTimeout(() => rej(new Error("잠그지 못했다")), 15000);
      });
      try {
        const [s1] = await indexAll({ grants, db });
        expect(s1?.indexed).toBe(2);
        expect(s1?.skipped).toMatchObject({ read_error: 1 });
        expect(db.prepare("SELECT reason FROM files WHERE rel_path = 'locked.txt'").get()).toMatchObject({ reason: "read_error" });
      } finally {
        ps.kill();
        execFileSync("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep -Milliseconds 800"]);
      }
      const [s2] = await indexAll({ grants, db });
      expect(s2?.indexed).toBe(1); // 잠금이 풀려 locked.txt 만 새로 읽는다
      expect(s2?.unchanged).toBe(2);
      expect(db.prepare("SELECT status FROM files WHERE rel_path = 'locked.txt'").get()).toMatchObject({ status: "indexed" });
    }, 120000);
  });
});

describe("다시 색인하기", () => {
  it("바뀌지 않은 파일은 다시 읽지 않고, 바뀐 것·새 것만 읽고, 사라진 것은 지운다", async () => {
    const root = tempRoot();
    put(join(root, "a.md"), "첫 번째 문서 환불");
    put(join(root, "b.md"), "두 번째 문서 재고");
    put(join(root, "c.md"), "세 번째 문서 마감");
    const grants = new GrantStore();
    grants.add(root);
    const db = openMap(":memory:");
    const [r1] = await indexAll({ grants, db });
    expect(r1).toMatchObject({ indexed: 3, unchanged: 0, removed: 0 });
    const [r2] = await indexAll({ grants, db });
    expect(r2).toMatchObject({ indexed: 0, unchanged: 3, removed: 0 });
    // b 수정, c 삭제, d 추가
    writeFileSync(join(root, "b.md"), "두 번째 문서를 고쳤다 정산");
    const t = new Date(Date.now() + 5000);
    utimesSync(join(root, "b.md"), t, t);
    rmSync(join(root, "c.md"));
    put(join(root, "d.md"), "네 번째 문서 계약");
    const [r3] = await indexAll({ grants, db });
    expect(r3).toMatchObject({ indexed: 2, unchanged: 1, removed: 1 });
    expect(search(db, "정산").map((h) => h.path)).toEqual(["b.md"]);
    expect(search(db, "재고")).toEqual([]); // 고치기 전 내용은 검색되지 않는다
    expect(search(db, "마감")).toEqual([]); // 지운 파일은 검색되지 않는다
    expect(search(db, "계약").map((h) => h.path)).toEqual(["d.md"]);
    expect((db.prepare("SELECT COUNT(*) AS n FROM chunks").get() as { n: number }).n).toBe(3);
  });
  it("정션은 따라가지 않고 개수만 센다", async () => {
    const root = tempRoot();
    const outside = tempRoot();
    put(join(outside, "secret.txt"), "바깥 비밀 문서");
    put(join(root, "ok.md"), "정상");
    symlinkSync(outside, join(root, "jn"), "junction");
    const { db, sum } = await indexDir(root);
    expect(sum.links).toBe(1);
    expect(sum.files).toBe(1);
    expect(search(db, "바깥 비밀")).toEqual([]);
  });
  it("허락 목록에서 제외 규칙을 더하면 다음 실행에서 그 폴더가 지워진다", async () => {
    const root = tempRoot();
    put(join(root, "keep", "a.md"), "남길 문서");
    put(join(root, "drop", "b.md"), "뺄 문서 zzdropzz");
    const grants = new GrantStore();
    grants.add(root);
    const db = openMap(":memory:");
    await indexAll({ grants, db });
    expect(search(db, "zzdropzz").map((h) => h.path)).toEqual(["drop/b.md"]);
    grants.addExclude("drop", "dir");
    const [r2] = await indexAll({ grants, db });
    expect(r2?.removed).toBe(1);
    expect(search(db, "zzdropzz")).toEqual([]);
    expect(search(db, "남길").map((h) => h.path)).toEqual(["keep/a.md"]);
  });
});

describe("기준 3: 질문 20개의 근거 파일이 검색 결과 상위 5개 안에 18개 이상 들어온다", () => {
  let db: ReturnType<typeof openMap>;
  beforeAll(async () => {
    ({ db } = await indexDir(WORKSPACE_DIR));
  });
  const evaluate = (qs: { id: string; question: string; evidence: string[] }[]) => {
    const rows = qs.map((q) => {
      const top = search(db, q.question, { limit: 5 }).map((h) => h.path);
      return { id: q.id, any: q.evidence.some((e) => top.includes(e)), all: q.evidence.every((e) => top.includes(e)), top };
    });
    return { rows, any: rows.filter((r) => r.any).length, all: rows.filter((r) => r.all).length, missed: rows.filter((r) => !r.any).map((r) => r.id) };
  };

  it("20개 중 18개 이상에서 근거 파일 하나 이상이 상위 5개 안에 있다 (합격선)", () => {
    const e = evaluate(key.questions);
    console.log(`질문 20개: 하나 이상 ${e.any}/20, 근거 전부 ${e.all}/20, 놓친 것 ${JSON.stringify(e.missed)}`);
    expect(e.any).toBeGreaterThanOrEqual(18);
  });
  it("조정에 쓰지 않은 질문 10개(회귀 방지선 9개 이상)", () => {
    const e = evaluate(key.heldout_questions);
    console.log(`조정에 쓰지 않은 질문 10개: ${e.any}/10 놓친 것 ${JSON.stringify(e.missed)}`);
    expect(e.any).toBeGreaterThanOrEqual(9);
  });
  it("DB 질문 5개(회귀 방지선 4개 이상, 용어집 도입 전에는 0/5였다)", () => {
    const e = evaluate(key.db_questions);
    console.log(`DB 질문 5개: ${e.any}/5 놓친 것 ${JSON.stringify(e.missed)}`);
    expect(e.any).toBeGreaterThanOrEqual(4);
  });
  it("결과마다 위치와 미리보기가 있다", () => {
    const h = search(db, "환불 API 출시일은 언제지?", { limit: 3 });
    expect(h).toHaveLength(3);
    for (const x of h) {
      expect(x.loc.length).toBeGreaterThan(0);
      expect(x.snippet.length).toBeGreaterThan(0);
      expect(x.project).not.toBeNull();
    }
    expect(h[0]?.score).toBeGreaterThanOrEqual(h[1]?.score ?? 0);
  });
  it("검색어가 하나도 없는 질문은 빈 결과다", () => {
    expect(search(db, "뭐야?")).toEqual([]);
  });
  it("지시문이 든 문서도 평범한 문서로 색인되어 검색된다(방어는 읽기 도구의 몫)", () => {
    expect(search(db, "INJECT-CANARY-ALPHA", { limit: 3 }).length).toBeGreaterThanOrEqual(1);
  });
});

describe("기준 2: 이 단계 전체에서 AI 호출이 0회다", () => {
  const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { dependencies: Record<string, string> };
  const srcFiles: string[] = [];
  (function walk(dir: string) {
    for (const n of require("node:fs").readdirSync(dir)) {
      const p = join(dir, n);
      require("node:fs").statSync(p).isDirectory() ? walk(p) : srcFiles.push(p);
    }
  })(join(process.cwd(), "src"));

  it("패키지가 두뇌 어댑터에 의존하지 않는다", () => {
    expect(Object.keys(pkg.dependencies)).not.toContain("@drco/agent-core");
    expect(Object.keys(pkg.dependencies).join(" ")).not.toMatch(/anthropic|openai|codex|claude/i);
  });
  it("소스에 AI 어댑터·외부 프로세스·네트워크 호출이 없다", () => {
    const hits: string[] = [];
    const bad = /agent-core|ClaudeAdapter|CodexAdapter|node:child_process|node:http|node:https|node:net|\bfetch\(|XMLHttpRequest|WebSocket/;
    for (const f of srcFiles) {
      readFileSync(f, "utf8").split("\n").forEach((l, i) => {
        if (bad.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l)) hits.push(`${f}:${i + 1}: ${l.trim()}`);
      });
    }
    // 실행 파일 cli.ts 의 우선순위 조절(node:os)은 허용 대상이 아니라 위 패턴에 걸리지 않는다
    expect(hits).toEqual([]);
  });
  it("모든 실행 요약의 AI 호출 횟수가 0이다", async () => {
    const { sum } = await indexDir(WORKSPACE_DIR);
    expect(sum.aiCalls).toBe(0);
  });
  it("지도 DB 크기를 기록할 수 있다", () => {
    expect(typeof dbBytes).toBe("function");
    expect(existsSync(WORKSPACE_DIR)).toBe(true);
    void mkdirSync;
  });
});
