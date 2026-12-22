import { DatabaseSync } from "node:sqlite";
import { redactSecrets } from "@drco/workspace";
import type { ExtractOutcome, Segment } from "./types.js";
import { aliasesFor } from "./glossary.js";
import { fail } from "./types.js";

const SKIP_COLUMN = /pass|secret|token|hash|salt|key|ssn|jumin|card|account|phone|mail|addr/i;
const SAMPLE_VALUES = 12;

/**
 * SQLite 파일의 구조를 글로 만든다: 테이블, 열, 행 수, 값 예시. 읽기 전용으로 열고 행 전체를 읽지 않는다.
 * 비밀·개인정보로 보이는 열의 값은 예시에 넣지 않는다. (DB 연결과 질의는 11단계)
 */
export function extractSqlite(path: string): ExtractOutcome {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[];
    if (tables.length === 0) return fail("skipped", "empty");
    const segments: Segment[] = [];
    for (const { name } of tables) {
      const q = `"${name.replace(/"/g, '""')}"`;
      const cols = db.prepare(`PRAGMA table_info(${q})`).all() as { name: string; type: string }[];
      const rows = (db.prepare(`SELECT COUNT(*) AS n FROM ${q}`).get() as { n: number }).n;
      const lines = [`테이블 ${name} (${rows}행): 열 ${cols.map((c) => `${c.name}(${c.type || "?"})`).join(", ")}`];
      const alias = new Set<string>(aliasesFor(name, ...cols.map((c) => c.name)));
      for (const c of cols) {
        if (SKIP_COLUMN.test(c.name)) continue;
        const cq = `"${c.name.replace(/"/g, '""')}"`;
        if (/INT|REAL|NUM|FLOA|DOUB/i.test(c.type)) {
          const r = db.prepare(`SELECT MIN(${cq}) AS lo, MAX(${cq}) AS hi FROM ${q}`).get() as { lo: unknown; hi: unknown };
          if (r.lo !== null) lines.push(`${c.name} 범위: ${String(r.lo)} ~ ${String(r.hi)}`);
        } else {
          const vals = (db.prepare(`SELECT DISTINCT ${cq} AS v FROM ${q} WHERE ${cq} IS NOT NULL LIMIT ${SAMPLE_VALUES}`).all() as { v: unknown }[])
            .map((x) => String(x.v)).filter((v) => v.length > 0 && v.length <= 60);
          if (vals.length) {
            lines.push(`${c.name} 값 예시: ${redactSecrets(vals.join(", ")).text}`);
            aliasesFor(...vals).forEach((a) => alias.add(a));
          }
        }
      }
      if (alias.size) lines.push(`한국어 별칭: ${[...alias].join(" ")}`);
      segments.push({ loc: `테이블 ${name}`, text: lines.join("\n") });
    }
    return { ok: true, segments, truncated: false };
  } catch (e) {
    const msg = String(e);
    return /not a database|encrypted|malformed/i.test(msg) ? fail("skipped", "corrupt") : fail("skipped", "read_error");
  } finally {
    try {
      db?.close();
    } catch {
      /* 닫기 실패는 무시 */
    }
  }
}
