import { readFileSync } from "node:fs";
import { openMap, search } from "../src/index.js";
const key = JSON.parse(readFileSync("C:/workspace/Dr.Co/tests/fixtures/answer_key.json", "utf8"));
const db = openMap(process.argv[2] as string);
const which = process.argv[3] ?? "main";
const set = which === "heldout" ? key.heldout_questions : which === "db" ? key.db_questions : key.questions;
let hit = 0, all = 0;
for (const q of set) {
  const hits = search(db, q.question, { limit: 5 });
  const paths = hits.map((h) => h.path);
  const got = q.evidence.filter((e: string) => paths.includes(e.replace(/^\//, "")));
  const ok = got.length > 0;
  if (ok) hit++;
  if (got.length === q.evidence.length) all++;
  console.log(`${ok ? "O" : "X"} ${q.id} ${q.question}\n    근거: ${q.evidence.join(", ")}\n    상위: ${paths.map((p: string, i: number) => `${i + 1}.${p.split("/").slice(-1)[0]}`).join("  ")}`);
}
console.log(`\n근거 파일이 상위 5개 안에 하나 이상: ${hit}/${set.length}, 근거 전부: ${all}/${set.length}`);
