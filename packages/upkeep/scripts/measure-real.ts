// 실제 작업 폴더 측정(AI 를 부르지 않는다). 파일 이름·내용은 출력하지 않고 집계만 낸다.
// 사용: node --import tsx scripts/measure-real.ts <db> <루트> [--exclude-dir 이름]...
import { constants, setPriority } from "node:os";
import { GrantStore } from "@drco/workspace";
import { dbBytes, indexAll, openMap } from "@drco/map";
import { refreshSummaries, type Summarizer } from "../src/index.js";

const [dbFile, root, ...rest] = process.argv.slice(2) as [string, string, ...string[]];
try { setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* 그대로 */ }
const grants = new GrantStore();
grants.add(root);
rest.forEach((a, i) => { if (a === "--exclude-dir" && rest[i + 1]) grants.addExclude(rest[i + 1] as string, "dir"); });
const db = openMap(dbFile);

async function run(label: string, deep = false) {
  const t0 = Date.now();
  const [s] = await indexAll({ grants, db, deep });
  const ms = Date.now() - t0;
  const r = s as NonNullable<typeof s>;
  console.log(JSON.stringify({ label, ms, files: r.files, indexed: r.indexed, unchanged: r.unchanged, contentSame: r.contentSame, changes: r.changes, removed: r.removed, errors: r.errors.length }));
}

await run("1 첫 실행(해시 채우기)");
await run("2 변경 없음 재훑기");
await run("3 변경 없음 재훑기 한 번 더");
const never: Summarizer = { promptVersion: "p1", summarize: async () => { throw new Error("AI 를 부르면 안 된다"); } };
const t0 = Date.now();
const dry = await refreshSummaries(db, { summarizer: never, dryRun: true });
console.log(JSON.stringify({ label: "4 요약 계획(dryRun)", ms: Date.now() - t0, hits: dry.fileHits + dry.projectHits, pending: dry.pending, waiting: dry.projectsWaiting }));
await run("5 깊은 확인(전부 다시 읽어 해시 비교)", true);
const n = (q: string) => (db.prepare(q).get() as { n: number }).n;
console.log(JSON.stringify({ label: "6 지도", files: n("SELECT count(*) n FROM files"), hashed: n("SELECT count(*) n FROM files WHERE content_hash IS NOT NULL"),
  distinctHashes: n("SELECT count(DISTINCT content_hash) n FROM files"), summarizable: n("SELECT count(*) n FROM files WHERE status='indexed' AND content_hash IS NOT NULL AND text_len >= 80"),
  projects: n("SELECT count(*) n FROM projects"), changesRows: n("SELECT count(*) n FROM changes"), dbBytes: dbBytes(dbFile) }));
db.close();
