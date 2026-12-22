import type { DatabaseSync } from "node:sqlite";
import { ensureAutonomySchema } from "./schema.js";

export interface Spend {
  calls: number;
  tokens: number;
}

/** 실패해서 토큰 수를 모르는 호출 하나를 예산에서 이만큼으로 친다 */
export const FAILED_CALL_TOKENS = 3000;
const TOK = "input_tokens + output_tokens + cache_read_tokens + cache_create_tokens";

/** 자율 루프(trigger_kind 가 auto 로 시작하는 호출)가 since 이후 쓴 양. 대화는 세지 않는다. */
export function autonomousSpend(db: DatabaseSync, sinceIso: string): Spend {
  ensureAutonomySchema(db);
  // 실패한 호출은 쓴 토큰을 알 수 없어 0 으로 적힌다. 실제로는 한도를 썼으므로 어림값(FAILED_CALL_TOKENS)으로 센다.
  const r = db.prepare(`SELECT count(*) AS calls, coalesce(sum(CASE WHEN ok = 0 AND (${TOK}) = 0 THEN ${FAILED_CALL_TOKENS} ELSE ${TOK} END), 0) AS tokens FROM ledger WHERE trigger_kind LIKE 'auto%' AND at >= ?`).get(sinceIso) as { calls: number; tokens: number };
  return { calls: Number(r.calls), tokens: Number(r.tokens) };
}

/** 최근 호출 평균 토큰(예산을 호출 수로 바꾸는 데 쓴다) */
export function avgTokensPerCall(db: DatabaseSync): number {
  const r = db.prepare(`SELECT avg(${TOK}) AS a FROM (SELECT * FROM ledger WHERE ok = 1 AND (${TOK}) > 0 ORDER BY id DESC LIMIT 40)`).get() as { a: number | null };
  return Math.max(1500, Math.round(r.a ?? 6000));
}

export interface WasteCause {
  id: "failed" | "repeat" | "hot_file" | "empty_result";
  title: string;
  calls: number;
  tokens: number;
  /** 규칙으로 막으려면 무엇을 하면 되는가 */
  suggestion: string;
  examples: string[];
}

/**
 * 토큰 장부에서 낭비가 큰 원인을 찾는다.
 *  - failed: 실패한 호출(재시도 포함)
 *  - repeat: 같은 내용(키)을 두 번 이상 부른 것(캐시가 있어야 할 곳이 빠진 경우)
 *  - hot_file: 하루에 같은 파일을 여러 번 다시 읽은 것(계속 바뀌는 파일)
 *  - empty_result: 읽었더니 일 항목이 하나도 없던 추출(이런 종류의 파일은 선별에서 걸러야 한다)
 */
export function wasteReport(db: DatabaseSync, sinceIso = "1970-01-01T00:00:00Z"): { total: Spend; causes: WasteCause[]; top3: WasteCause[] } {
  ensureAutonomySchema(db);
  const total = db.prepare(`SELECT count(*) AS calls, coalesce(sum(${TOK}), 0) AS tokens FROM ledger WHERE at >= ?`).get(sinceIso) as unknown as Spend;
  const rows = db.prepare(`SELECT kind, target, key, ok, detail, (${TOK}) AS tok, at FROM ledger WHERE at >= ?`).all(sinceIso) as { kind: string; target: string; key: string; ok: number; detail: string | null; tok: number; at: string }[];
  const sum = (xs: typeof rows) => xs.reduce((a, r) => a + r.tok, 0);
  const failed = rows.filter((r) => r.ok === 0);
  const byKey = new Map<string, typeof rows>();
  for (const r of rows.filter((x) => x.ok === 1)) (byKey.get(`${r.kind}|${r.key}`) ?? byKey.set(`${r.kind}|${r.key}`, []).get(`${r.kind}|${r.key}`)!).push(r);
  const repeat = [...byKey.values()].filter((g) => g.length > 1).flatMap((g) => g.slice(1));
  const byDayTarget = new Map<string, typeof rows>();
  for (const r of rows.filter((x) => x.ok === 1 && (x.kind === "extract" || x.kind === "file" || x.kind === "project"))) {
    const k = `${r.target}|${r.at.slice(0, 10)}`;
    (byDayTarget.get(k) ?? byDayTarget.set(k, []).get(k)!).push(r);
  }
  const hot = [...byDayTarget.values()].filter((g) => g.length >= 3).flatMap((g) => g.slice(1));
  const empty = rows.filter((r) => r.kind === "extract" && r.ok === 1 && /항목 0개/.test(r.detail ?? ""));
  const mk = (id: WasteCause["id"], title: string, xs: typeof rows, suggestion: string): WasteCause => ({ id, title, calls: xs.length, tokens: sum(xs), suggestion, examples: [...new Set(xs.map((x) => x.target))].slice(0, 5) });
  const causes = [
    mk("failed", "실패한 호출", failed, "같은 파일에서 반복 실패하면 한동안 건너뛰는 규칙을 둔다"),
    mk("repeat", "같은 내용을 다시 부름", repeat, "해당 단계에 내용 해시 캐시를 건다"),
    mk("hot_file", "계속 바뀌는 파일을 하루에 여러 번 읽음", hot, "같은 파일은 하루 N회까지만 다시 읽고, 연속 저장은 더 길게 묶는다"),
    mk("empty_result", "읽었더니 일 항목이 없던 파일", empty, "이 종류의 파일(확장자·폴더)을 선별 규칙에서 미리 제외한다"),
  ].filter((c) => c.calls > 0);
  causes.sort((a, b) => b.tokens - a.tokens);
  return { total, causes, top3: causes.slice(0, 3) };
}
