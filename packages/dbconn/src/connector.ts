import { redactSecrets } from "@drco/workspace";
import { checkReadOnlySql } from "./sql-guard.js";
import { runChild, RunnerTimeout, type ChildResult } from "./runner.js";

export interface QueryLimits {
  /** 돌려주는 행 수 상한 */
  maxRows: number;
  /** 돌려주는 글자 수 상한(행을 JSON 으로 쓴 길이) */
  maxChars: number;
  /** 실행 시간 상한(ms). 넘으면 쿼리를 하는 프로세스를 끝낸다. */
  timeoutMs: number;
}

export const DEFAULT_LIMITS: QueryLimits = { maxRows: 100, maxChars: 20_000, timeoutMs: 5_000 };
/** 호출하는 쪽이 더 크게 달라고 해도 넘지 못하는 값 */
export const HARD_LIMITS: QueryLimits = { maxRows: 500, maxChars: 60_000, timeoutMs: 15_000 };

export const clampLimits = (l: Partial<QueryLimits> = {}): QueryLimits => ({
  maxRows: Math.max(1, Math.min(HARD_LIMITS.maxRows, Math.floor(l.maxRows ?? DEFAULT_LIMITS.maxRows))),
  maxChars: Math.max(500, Math.min(HARD_LIMITS.maxChars, Math.floor(l.maxChars ?? DEFAULT_LIMITS.maxChars))),
  timeoutMs: Math.max(100, Math.min(HARD_LIMITS.timeoutMs, Math.floor(l.timeoutMs ?? DEFAULT_LIMITS.timeoutMs))),
});

export type Cell = string | number | null;
export type QueryOutcome =
  | { ok: true; columns: string[]; rows: Record<string, Cell>[]; truncated: boolean; ms: number }
  | { ok: false; kind: "denied" | "timeout" | "error"; message: string };

const cleanCell = (v: unknown): Cell => (typeof v === "string" ? redactSecrets(v).text : (v as Cell));

/**
 * 읽기 쿼리를 한 문장만 실행한다. 3겹으로 막는다.
 *  1층 sql-guard: 글자 검사(SELECT/WITH/VALUES 한 문장, 쓰기·호출 키워드 거부)
 *  2층 자식 프로세스: 읽기 전용으로 연 연결 + query_only + SQLite 권한 검사기 + 두 번째 문장 검사
 *  3층 행 수·글자 수·시간 제한
 * `unsafeSkipGuard` 는 2층만으로도 막히는지 시험할 때만 쓴다.
 */
export async function queryDb(path: string, sql: string, limits?: Partial<QueryLimits>, opts: { unsafeSkipGuard?: boolean } = {}): Promise<QueryOutcome> {
  const lim = clampLimits(limits);
  let text = sql;
  if (!opts.unsafeSkipGuard) {
    const c = checkReadOnlySql(sql);
    if (!c.ok) return { ok: false, kind: "denied", message: `거부됨: ${c.reason}` };
    text = c.sql;
  }
  let r: ChildResult;
  try {
    r = await runChild({ op: "query", path, sql: text, maxRows: lim.maxRows, maxChars: lim.maxChars, checkTail: true }, lim.timeoutMs);
  } catch (e) {
    if (e instanceof RunnerTimeout) return { ok: false, kind: "timeout", message: `시간 제한(${lim.timeoutMs}ms)을 넘겨 중단했다. 조건을 더 좁혀 다시 쓴다.` };
    return { ok: false, kind: "error", message: e instanceof Error ? e.message : String(e) };
  }
  if (!r.ok) {
    const denied = /not authorized|readonly|read-only|여러 개/i.test(r.error);
    return { ok: false, kind: denied ? "denied" : "error", message: denied ? `거부됨: ${r.error}` : `쿼리 오류: ${r.error}` };
  }
  const rows = (r.rows as Record<string, unknown>[]).map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, cleanCell(v)])));
  return { ok: true, columns: r.columns as string[], rows, truncated: Boolean(r.truncated), ms: r.ms };
}

export interface TableSchema {
  name: string;
  rows: number;
  columns: { name: string; type: string; notNull: boolean; pk: boolean; sensitive: boolean }[];
  foreignKeys: { column: string; refTable: string; refColumn: string }[];
  indexes: { name: string; unique: boolean }[];
}

export async function readSchema(path: string, timeoutMs = 10_000): Promise<TableSchema[]> {
  const r = await runChild({ op: "schema", path }, timeoutMs);
  if (!r.ok) throw new Error(r.error);
  return r.tables as TableSchema[];
}

export interface TableState {
  name: string;
  rows: number;
  /** 날짜·시각처럼 보이는 열의 최댓값 */
  marks: Record<string, string | null>;
  /** 행 내용 전체의 해시(행이 많으면 null) */
  hash: string | null;
}
export interface DbFingerprint {
  schemaHash: string;
  tables: TableState[];
}

export async function readFingerprint(path: string, o: { hashMaxRows?: number; timeoutMs?: number } = {}): Promise<DbFingerprint> {
  const r = await runChild({ op: "fingerprint", path, hashMaxRows: o.hashMaxRows ?? 100_000 }, o.timeoutMs ?? 30_000);
  if (!r.ok) throw new Error(r.error);
  return { schemaHash: r.schemaHash as string, tables: r.tables as TableState[] };
}

/** 사람과 AI 가 읽는 스키마 요약 글 */
export function schemaText(tables: TableSchema[]): string {
  return tables
    .map((t) => {
      const cols = t.columns.map((c) => `${c.name} ${c.type || ""}${c.pk ? " PK" : ""}${c.sensitive ? " (값 가림)" : ""}`.trim()).join(", ");
      const fks = t.foreignKeys.map((f) => `${f.column}→${f.refTable}.${f.refColumn}`).join(", ");
      return `- ${t.name} (행 ${t.rows}): ${cols}${fks ? ` | 관계: ${fks}` : ""}`;
    })
    .join("\n");
}
