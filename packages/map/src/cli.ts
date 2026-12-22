import { setPriority, constants } from "node:os";
import { GrantStore } from "@drco/workspace";
import { openMap } from "./db.js";
import { dbBytes, indexAll } from "./indexer.js";
import { search } from "./search.js";

/**
 * 사용법
 *   색인:  tsx src/cli.ts index --db <파일> --root <폴더> [--root <폴더>...] [--exclude-dir <이름>]... [--throttle <ms>] [--low]
 *   검색:  tsx src/cli.ts search --db <파일> "<질문>" [--limit 5]
 * 이 프로그램은 AI 를 부르지 않는다.
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function args(name: string): string[] {
  const out: string[] = [];
  process.argv.forEach((a, i) => { if (a === name && process.argv[i + 1]) out.push(process.argv[i + 1] as string); });
  return out;
}

const cmd = process.argv[2];
const dbPath = arg("--db");
if (!dbPath || (cmd !== "index" && cmd !== "search")) {
  console.error("사용법: cli.ts index|search --db <파일> ...");
  process.exit(2);
}

if (cmd === "index") {
  if (process.argv.includes("--low")) {
    try { setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* 권한이 없으면 그대로 */ }
  }
  const grants = new GrantStore();
  for (const r of args("--root")) grants.add(r);
  for (const d of args("--exclude-dir")) grants.addExclude(d, "dir");
  const db = openMap(dbPath);
  const t0 = Date.now();
  const cpu0 = process.cpuUsage();
  let last = 0;
  const sums = await indexAll({
    grants, db, throttleMs: arg("--throttle") ? Number(arg("--throttle")) : undefined,
    onProgress: (p) => { if (Date.now() - last > 15000) { last = Date.now(); console.error(`  ... ${p.rootName}: ${p.files}개 훑음, ${p.indexed}개 색인 (${Math.round((Date.now() - t0) / 1000)}초)`); } },
  });
  const cpu = process.cpuUsage(cpu0);
  db.close();
  console.log(JSON.stringify({ sums, wallMs: Date.now() - t0, cpuMs: Math.round((cpu.user + cpu.system) / 1000), dbBytes: dbBytes(dbPath), rssMb: Math.round(process.memoryUsage().rss / 1048576) }, null, 1));
} else {
  const db = openMap(dbPath);
  const q = process.argv.slice(3).filter((a, i, all) => !a.startsWith("--") && !(all[i - 1] ?? "").startsWith("--"))[0] ?? "";
  for (const h of search(db, q, { limit: Number(arg("--limit") ?? 5) })) console.log(`${h.score.toFixed(2)}\t${h.path}\t[${h.loc}]\t${h.snippet}`);
  db.close();
}
