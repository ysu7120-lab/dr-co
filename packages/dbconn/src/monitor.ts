import { readFingerprint, type TableState } from "./connector.js";
import { quickStamp, stateHashOf, type Connection, type DbRegistry, type StoredState } from "./registry.js";

export type CheckResult =
  | { status: "unavailable"; reason: string }
  /** 파일 크기·수정 시각·변경 횟수가 그대로다. DB 를 열지도 않았다. */
  | { status: "unchanged"; opened: false; state: StoredState; needsAnalysis: boolean }
  /** 파일은 건드려졌지만 내용(스키마·행 수·시각·행 내용)은 같다 */
  | { status: "same_content"; opened: true; state: StoredState; needsAnalysis: boolean }
  | { status: "changed"; opened: true; state: StoredState; first: boolean; schemaChanged: boolean; changedTables: string[]; needsAnalysis: true };

const sameTable = (a: TableState | undefined, b: TableState): boolean =>
  !!a && a.rows === b.rows && a.hash === b.hash && JSON.stringify(a.marks) === JSON.stringify(b.marks);

/**
 * DB 가 바뀌었는지 싸게 확인한다. 1) 파일 도장(크기·수정 시각·변경 횟수)이 같으면 DB 를 열지 않는다.
 * 2) 다르면 스키마 해시와 테이블별 행 수·최신 시각·행 내용 해시를 다시 구해 진짜 바뀐 테이블을 찾는다.
 * 분석이 필요한지는 "마지막으로 분석한 상태와 지금 상태가 다른가"로 정한다.
 */
export async function checkDb(reg: DbRegistry, conn: Connection): Promise<CheckResult> {
  const r = reg.resolve(conn);
  if (!r.ok) return { status: "unavailable", reason: r.reason };
  const prev = reg.getState(conn.id);
  const quick = quickStamp(r.real);
  if (prev && prev.quick === quick) return { status: "unchanged", opened: false, state: prev, needsAnalysis: prev.analyzedHash !== prev.stateHash };
  const fp = await readFingerprint(r.real);
  const stateHash = stateHashOf(fp.schemaHash, fp.tables);
  const state = reg.saveState(conn.id, { quick, schemaHash: fp.schemaHash, tables: fp.tables });
  if (prev && prev.stateHash === stateHash) return { status: "same_content", opened: true, state, needsAnalysis: state.analyzedHash !== state.stateHash };
  const before = new Map((prev?.tables ?? []).map((t) => [t.name, t]));
  const changedTables = fp.tables.filter((t) => !sameTable(before.get(t.name), t)).map((t) => t.name);
  for (const n of before.keys()) if (!fp.tables.some((t) => t.name === n)) changedTables.push(n);
  return { status: "changed", opened: true, state, first: !prev, schemaChanged: !!prev && prev.schemaHash !== fp.schemaHash, changedTables, needsAnalysis: true };
}
