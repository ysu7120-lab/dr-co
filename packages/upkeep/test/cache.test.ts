import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { indexAll } from "@drco/map";
import { ledgerTotals, readLedger, refreshSummaries } from "../src/index.js";
import { FakeSummarizer, copyWorkspace, cycle, openAt } from "./helpers.js";

type Env = ReturnType<typeof copyWorkspace>;
let env: Env;
let s: FakeSummarizer;

const FILES = 26;
const PROJECTS = 3;
const ORDERS = "orderhub-api/src/orders.py";

function changesOf(db: ReturnType<typeof openAt>["db"], sinceRun = 0) {
  return db.prepare("SELECT kind, rel_path, old_rel FROM changes WHERE run_id > ? ORDER BY id").all(sinceRun) as { kind: string; rel_path: string; old_rel: string | null }[];
}
const lastRun = (db: ReturnType<typeof openAt>["db"]) => Number((db.prepare("SELECT max(id) m FROM runs").get() as { m: number }).m);
const mv = (a: string, b: string) => {
  mkdirSync(dirname(b), { recursive: true });
  renameSync(a, b);
};

beforeEach(() => {
  env = copyWorkspace();
  s = new FakeSummarizer();
});

describe("기준 1: 아무것도 바꾸지 않고 재시작하면 AI 호출이 0회다", () => {
  it("처음에는 파일 26개와 프로젝트 3개를 요약하고, 닫았다 다시 열면 0회다", async () => {
    let { db, grants } = openAt(env.dbFile, env.root);
    const first = await cycle(db, grants, s, "startup");
    expect(first.fileCalls).toBe(FILES);
    expect(first.projectCalls).toBe(PROJECTS);
    expect(first.failed).toBe(0);
    const ledgerBefore = readLedger(db).length;
    expect(ledgerBefore).toBe(FILES + PROJECTS);
    db.close();

    s = new FakeSummarizer(); // 새 프로세스를 흉내 낸다
    ({ db, grants } = openAt(env.dbFile, env.root));
    const sums = await indexAll({ grants, db });
    expect(sums[0]?.indexed).toBe(0);
    expect(sums[0]?.changes).toEqual({ added: 0, modified: 0, removed: 0, renamed: 0 });
    const again = await refreshSummaries(db, { summarizer: s, trigger: "startup" });
    expect(s.calls).toBe(0);
    expect(again.calls).toBe(0);
    expect(again.fileHits).toBe(FILES);
    expect(again.projectHits).toBe(PROJECTS);
    expect(readLedger(db).length).toBe(ledgerBefore);
    db.close();
  });

  it("해시가 없던 예전 지도(스키마 1)를 열면 해시만 채우고 변경으로 세지 않으며 AI 는 0회다", async () => {
    const { db, grants } = openAt(env.dbFile, env.root);
    await cycle(db, grants, s);
    s.reset();
    const indexedCount = (db.prepare("SELECT count(*) n FROM files WHERE status='indexed'").get() as { n: number }).n;
    db.exec("UPDATE files SET content_hash = NULL");
    const run0 = lastRun(db);
    const sums = await indexAll({ grants, db });
    expect(sums[0]?.changes).toEqual({ added: 0, modified: 0, removed: 0, renamed: 0 });
    expect(sums[0]?.contentSame).toBe(indexedCount);
    expect(changesOf(db, run0)).toEqual([]);
    const filled = (db.prepare("SELECT count(*) n FROM files WHERE status='indexed' AND content_hash IS NULL").get() as { n: number }).n;
    expect(filled).toBe(0);
    const r = await refreshSummaries(db, { summarizer: s });
    expect(r.calls).toBe(0);
  });

  it("요약기를 바꾸지 않은 채 열 번 더 돌려도 0회다", async () => {
    const { db, grants } = openAt(env.dbFile, env.root);
    await cycle(db, grants, s);
    s.reset();
    for (let i = 0; i < 10; i++) await cycle(db, grants, s);
    expect(s.calls).toBe(0);
  });
});

describe("기준 2: 파일 하나를 고치면 그 파일과 그 상위 요약만 다시 계산된다", () => {
  it("orders.py 를 고치면 파일 1개와 소속 프로젝트 1개만 부른다", async () => {
    const { db, grants } = openAt(env.dbFile, env.root);
    await cycle(db, grants, s);
    const before = readLedger(db).length;
    s.reset();
    appendFileSync(join(env.root, ORDERS), "\n# 환불 처리 순서를 바꿨다 — 새 규칙 적용\n");
    const r = await cycle(db, grants, s);
    expect(r.fileCalls).toBe(1);
    expect(r.projectCalls).toBe(1);
    expect(s.requests.map((q) => `${q.kind}:${q.name}`).sort()).toEqual([`file:${ORDERS}`, "project:orderhub-api"].sort());
    expect(r.fileHits).toBe(FILES - 1);
    expect(r.projectHits).toBe(PROJECTS - 1);
    const rows = readLedger(db, before);
    expect(rows.map((x) => x.cause).sort()).toEqual(["content_changed", "members_changed"]);
    expect(rows.find((x) => x.kind === "project")?.detail).toContain("src/orders.py");
    // 프로젝트 요약에는 고친 파일의 새 요약이 들어갔다
    expect(s.requests.find((q) => q.kind === "project")?.text).toContain(`src/orders.py`);
  });

  it("상위 프로젝트가 있으면 사슬을 따라 올라간다(안쪽 프로젝트를 고치면 바깥도 다시 계산)", async () => {
    // 모노레포: mono(.git) > mono/pkg(package.json)
    const mono = join(env.dir, "mono");
    mkdirSync(join(mono, ".git"), { recursive: true });
    mkdirSync(join(mono, "pkg"), { recursive: true });
    writeFileSync(join(mono, "README.md"), "# mono\n루트 문서입니다. 여러 패키지를 모아 둔 저장소이고 여기에는 충분히 긴 설명이 있어야 요약 대상이 된다.\n");
    writeFileSync(join(mono, "pkg", "package.json"), JSON.stringify({ name: "pkg", description: "패키지 설명이 충분히 길어서 요약 대상이 되도록 적은 문장입니다.", version: "1.0.0" }, null, 2));
    writeFileSync(join(mono, "pkg", "index.js"), "// 패키지 진입점입니다. 주문 목록을 읽어 합계를 계산하는 간단한 함수가 들어 있습니다.\nexport const total = (xs) => xs.reduce((a, b) => a + b, 0);\n");
    const { db, grants } = openAt(join(env.dir, "m.db"), mono);
    await cycle(db, grants, s);
    s.reset();
    appendFileSync(join(mono, "pkg", "index.js"), "export const avg = (xs) => total(xs) / xs.length;\n");
    await cycle(db, grants, s);
    expect(s.requests.map((q) => `${q.kind}:${q.name}`)).toEqual(["file:pkg/index.js", "project:pkg", "project:(루트)"]);
  });
});

describe("기준 3: 이름만 바꾸거나 옮기면 다시 요약하지 않는다", () => {
  async function primed() {
    const o = openAt(env.dbFile, env.root);
    await cycle(o.db, o.grants, s);
    s.reset();
    return o;
  }

  it("같은 프로젝트 안에서 이름 바꾸기·폴더 옮기기는 0회이고 변경 기록에는 renamed 로 남는다", async () => {
    const { db, grants } = await primed();
    const run0 = lastRun(db);
    mv(join(env.root, "orderhub-api/docs/배포절차.md"), join(env.root, "orderhub-api/docs/배포절차_최종.md"));
    mv(join(env.root, "orderhub-api/notes/scratch.md"), join(env.root, "orderhub-api/보관/메모/scratch.md"));
    const r = await cycle(db, grants, s);
    expect(s.calls).toBe(0);
    expect(r.calls).toBe(0);
    const ch = changesOf(db, run0);
    expect(ch.filter((c) => c.kind === "renamed").map((c) => [c.old_rel, c.rel_path])).toEqual(
      expect.arrayContaining([
        ["orderhub-api/docs/배포절차.md", "orderhub-api/docs/배포절차_최종.md"],
        ["orderhub-api/notes/scratch.md", "orderhub-api/보관/메모/scratch.md"],
      ]),
    );
    expect(ch.some((c) => c.kind === "added" || c.kind === "removed")).toBe(false);
  });

  it("프로젝트 폴더 이름을 바꿔도 0회다", async () => {
    const { db, grants } = await primed();
    mv(join(env.root, "재무자료"), join(env.root, "재무_자료_2026"));
    const r = await cycle(db, grants, s);
    expect(s.calls).toBe(0);
    expect(r.projectHits).toBe(PROJECTS);
  });

  it("다른 프로젝트로 옮기면 파일 요약은 다시 만들지 않는다. 구성이 바뀐 두 프로젝트만 다시 요약한다", async () => {
    const { db, grants } = await primed();
    mv(join(env.root, "업무문서/참고/벤더_안내문.txt"), join(env.root, "재무자료/벤더_안내문.txt"));
    const r = await cycle(db, grants, s);
    expect(r.fileCalls).toBe(0);
    expect(r.projectCalls).toBe(2);
    expect(s.requests.map((q) => q.name).sort()).toEqual(["업무문서", "재무자료"].sort());
  });

  it("서식만 바뀌어 수정 시각이 달라진 파일도(글이 같으면) 0회다", async () => {
    const { db, grants } = await primed();
    const p = join(env.root, ORDERS);
    const t = new Date(Date.now() + 60_000);
    utimesSync(p, t, t);
    const sums = await indexAll({ grants, db });
    expect(sums[0]?.contentSame).toBe(1);
    expect(sums[0]?.changes).toEqual({ added: 0, modified: 0, removed: 0, renamed: 0 });
    await refreshSummaries(db, { summarizer: s });
    expect(s.calls).toBe(0);
  });

  it("내용을 고쳤다가 원래대로 되돌리면 캐시에서 되살려 0회다", async () => {
    const { db, grants } = await primed();
    const p = join(env.root, ORDERS);
    const orig = readFileSync(p);
    appendFileSync(p, "\n# 임시 수정\n");
    await cycle(db, grants, s);
    expect(s.calls).toBe(2);
    s.reset();
    writeFileSync(p, orig);
    await cycle(db, grants, s);
    expect(s.calls).toBe(0);
  });
});

describe("기준 5: 앱이 꺼져 있는 동안 바뀐 파일을 재시작 때 빠짐없이 찾는다", () => {
  it("고침·추가·삭제·이름 바꿈을 모두 찾고, 그만큼만 요약한다", async () => {
    let { db, grants } = openAt(env.dbFile, env.root);
    await cycle(db, grants, s);
    const run0 = lastRun(db);
    db.close(); // 앱 종료

    // 꺼져 있는 동안
    appendFileSync(join(env.root, "업무문서/체크리스트/12월_할일.md"), "\n- [ ] 새 거래처 계약서 검토 (12/28까지)\n");
    writeFileSync(join(env.root, "업무문서/회의록/2026-12-21_신규회의.md"), "# 신규 회의\n\n참석: 김대리, 박과장\n결정: 반품 처리 절차를 다음 주까지 정리한다.\n담당: 박과장\n마감: 2026-12-28\n안건: 거래처별 반품 사유 코드를 통일하고, 환불 승인 단계를 두 단계로 줄이는 방안을 검토한다.\n");
    unlinkSync(join(env.root, "orderhub-api/notes/scratch.md"));
    mv(join(env.root, "업무문서/공문/대한유통_요청공문.pdf"), join(env.root, "업무문서/공문/대한유통_요청공문_접수.pdf"));

    s = new FakeSummarizer();
    ({ db, grants } = openAt(env.dbFile, env.root));
    const sums = await indexAll({ grants, db });
    expect(sums[0]?.changes).toEqual({ added: 1, modified: 1, removed: 1, renamed: 1 });
    const ch = changesOf(db, run0);
    expect(ch.map((c) => `${c.kind}:${c.rel_path}`).sort()).toEqual(
      [
        "added:업무문서/회의록/2026-12-21_신규회의.md",
        "modified:업무문서/체크리스트/12월_할일.md",
        "removed:orderhub-api/notes/scratch.md",
        "renamed:업무문서/공문/대한유통_요청공문_접수.pdf",
      ].sort(),
    );
    const r = await refreshSummaries(db, { summarizer: s, trigger: "startup" });
    // 파일: 고친 것 1 + 새 것 1. 프로젝트: 업무문서(고침·추가), orderhub-api(삭제)
    expect(r.fileCalls).toBe(2);
    expect(r.projectCalls).toBe(2);
    expect(s.requests.map((q) => `${q.kind}:${q.name}`).sort()).toEqual(
      ["file:업무문서/체크리스트/12월_할일.md", "file:업무문서/회의록/2026-12-21_신규회의.md", "project:업무문서", "project:orderhub-api"].sort(),
    );
    const rows = readLedger(db).filter((x) => x.trigger === "startup");
    expect(rows.find((x) => x.target === "orderhub-api")?.detail).toContain("삭제");
    expect(rows.find((x) => x.target === "업무문서")?.detail).toMatch(/수정.*추가|추가.*수정/s);
    db.close();
  });

  it("수정 시각을 되돌리고 크기를 같게 한 변경은 보통 훑기로는 놓치고, 깊은 확인으로 찾는다", async () => {
    const { db, grants } = openAt(env.dbFile, env.root);
    await cycle(db, grants, s);
    s.reset();
    const p = join(env.root, ORDERS);
    const st = statSync(p);
    const txt = readFileSync(p, "utf8");
    const i = txt.search(/[a-z]/);
    writeFileSync(p, txt.slice(0, i) + (txt[i] === "x" ? "y" : "x") + txt.slice(i + 1));
    utimesSync(p, st.atime, st.mtime);
    expect(statSync(p).size).toBe(st.size);

    const normal = await indexAll({ grants, db });
    expect(normal[0]?.changes.modified, "수정 시각과 크기만 보는 훑기의 한계: 이 변경은 보이지 않는다").toBe(0);
    const deep = await indexAll({ grants, db, deep: true });
    expect(deep[0]?.changes.modified).toBe(1);
    expect(deep[0]?.files).toBeGreaterThan(20);
    const r = await refreshSummaries(db, { summarizer: s });
    expect(r.fileCalls).toBe(1);
    expect(r.projectCalls).toBe(1);
  });
});

describe("기준 6: 토큰 장부에 호출마다 원인과 사용량이 남는다", () => {
  it("모든 호출이 한 줄씩이고 원인·대상·모델·토큰이 있으며 합계가 맞는다", async () => {
    const { db, grants } = openAt(env.dbFile, env.root);
    const first = await cycle(db, grants, s, "startup");
    const rows = readLedger(db);
    expect(rows.length).toBe(s.calls);
    for (const r of rows) {
      expect(r.ok).toBe(true);
      expect(r.target.length).toBeGreaterThan(0);
      expect(["new_file", "new_project"]).toContain(r.cause);
      expect(r.model).toBe("fake-model");
      expect(r.inputTokens).toBeGreaterThan(0);
      expect(r.outputTokens).toBeGreaterThan(0);
      expect(r.trigger).toBe("startup");
    }
    const t = ledgerTotals(db);
    expect(t.inputTokens).toBe(first.inputTokens);
    expect(t.outputTokens).toBe(first.outputTokens);
    expect(t.byCause).toEqual({ new_file: FILES, new_project: PROJECTS });
    appendFileSync(join(env.root, ORDERS), "\n# 변경\n");
    await cycle(db, grants, s, "manual");
    const added = readLedger(db, rows.length);
    expect(added.map((r) => [r.kind, r.cause, r.trigger])).toEqual([["file", "content_changed", "manual"], ["project", "members_changed", "manual"]]);
    expect(added[0]?.target).toBe(ORDERS);
  });

  it("실패한 호출도 장부에 남고, 캐시에는 들어가지 않아 다음에 다시 시도한다", async () => {
    const { db, grants } = openAt(env.dbFile, env.root);
    s.failWhen = (q) => q.name === ORDERS;
    const r1 = await cycle(db, grants, s);
    expect(r1.failed).toBe(1);
    expect(r1.fileCalls).toBe(FILES - 1);
    expect(r1.projectsWaiting).toBe(1); // 파일 요약이 하나 없는 프로젝트는 기다린다
    const bad = readLedger(db).filter((x) => !x.ok);
    expect(bad).toHaveLength(1);
    expect(bad[0]?.target).toBe(ORDERS);
    expect(bad[0]?.error).toContain("가짜 실패");
    s.failWhen = null;
    s.reset();
    const r2 = await cycle(db, grants, s);
    expect(s.requests.map((q) => q.name).sort()).toEqual([ORDERS, "orderhub-api"].sort());
    expect(r2.failed).toBe(0);
  });

  it("호출 한도를 두면 넘는 만큼은 미루고, 다음 실행에서 이어 가며 중복 호출이 없다", async () => {
    const { db, grants } = openAt(env.dbFile, env.root);
    const total = FILES + PROJECTS;
    let calls = 0;
    let rounds = 0;
    while (calls < total && rounds++ < 20) {
      await indexAll({ grants, db });
      const r = await refreshSummaries(db, { summarizer: s, maxCalls: 10 });
      expect(r.calls).toBeLessThanOrEqual(10);
      calls += r.calls;
    }
    expect(s.calls).toBe(total);
    expect(new Set(s.requests.map((q) => `${q.kind}:${q.name}`)).size).toBe(total);
  });

  it("호출 한도가 있으면 가장 최근에 바뀐 파일부터 요약한다", async () => {
    const { db, grants } = openAt(env.dbFile, env.root);
    const newest = join(env.root, "재무자료/2026_월별매출집계.xlsx");
    const t = new Date(Date.now() + 3_600_000);
    utimesSync(newest, t, t);
    await indexAll({ grants, db });
    await refreshSummaries(db, { summarizer: s, maxCalls: 3 });
    expect(s.requests[0]?.name).toBe("재무자료/2026_월별매출집계.xlsx");
    expect(s.calls).toBe(3);
  });

  it("dryRun 은 호출도 장부 기록도 하지 않고 부르게 될 양만 센다", async () => {
    const { db, grants } = openAt(env.dbFile, env.root);
    await indexAll({ grants, db });
    const r = await refreshSummaries(db, { summarizer: s, dryRun: true });
    expect(s.calls).toBe(0);
    expect(readLedger(db)).toHaveLength(0);
    expect(r.pending.files).toBe(FILES);
    expect(r.pending.inputChars).toBeGreaterThan(1000);
  });
});
