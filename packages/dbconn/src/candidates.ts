import type { DatabaseSync } from "node:sqlite";
import type { GrantStore } from "@drco/workspace";
import type { DbRegistry } from "./registry.js";

export interface DbCandidate {
  engine: "sqlite" | "postgres" | "mysql" | "mssql";
  /** 사용자에게 보이는 위치: `폴더/파일` */
  source: string;
  /** SQLite 파일이면 연결할 때 쓰는 표기 */
  connectPath?: string;
  /** 서버 DB: 주소·포트·DB 이름(사용자 이름과 비밀번호는 담지 않는다) */
  host?: string;
  port?: number;
  database?: string;
  /** 지금 연결할 수 있는가. 서버 DB 드라이버는 아직 없다. */
  supported: boolean;
  note: string;
}

const URL_RE = /\b(postgres(?:ql)?|mysql|mariadb|sqlserver|mssql):\/\/(?:[^\s:@/]*(?::[^\s@/]*)?@)?([A-Za-z0-9_.-]+)(?::(\d{2,5}))?(?:\/([A-Za-z0-9_.-]+))?/gi;
const ENGINE: Record<string, DbCandidate["engine"]> = { postgres: "postgres", postgresql: "postgres", mysql: "mysql", mariadb: "mysql", sqlserver: "mssql", mssql: "mssql" };

/**
 * 연결할 만한 DB 를 지도에서 찾는다. 파일을 새로 읽지 않고 이미 색인된 것만 본다(제외·비밀 규칙을 이미 지난 내용).
 *  - SQLite 파일(`.db` `.sqlite` …)
 *  - 문서·설정 파일에 적힌 접속 문자열(Postgres/MySQL/MSSQL). 사용자 이름과 비밀번호는 후보에 담지 않는다.
 * 비밀번호가 필요한 서버 DB 는 지금은 후보로만 보여 준다.
 */
export function detectCandidates(map: DatabaseSync, grants: GrantStore, registry: DbRegistry): DbCandidate[] {
  const names = new Map(grants.list().map((g) => [g.id, g.name]));
  const connected = new Set(registry.list().map((c) => `${c.rootId}|${c.rel}`));
  const out: DbCandidate[] = [];
  const files = map.prepare("SELECT root_id AS rootId, rel_path AS rel FROM files WHERE kind = 'sqlite' ORDER BY rel_path").all() as { rootId: string; rel: string }[];
  for (const f of files) {
    const root = names.get(f.rootId);
    if (!root || connected.has(`${f.rootId}|${f.rel}`)) continue;
    if (grants.excludes().isExcludedPath(f.rel.split("/"))) continue;
    out.push({ engine: "sqlite", source: `${root}/${f.rel}`, connectPath: `${root}/${f.rel}`, supported: true, note: "SQLite 파일. 읽기 전용으로 연결한다." });
  }
  const seen = new Set<string>();
  const chunks = map.prepare(
    "SELECT f.root_id AS rootId, f.rel_path AS rel, c.text AS text FROM chunks c JOIN files f ON f.id = c.file_id WHERE c.text LIKE '%://%' AND (c.text LIKE '%postgres%' OR c.text LIKE '%mysql%' OR c.text LIKE '%mariadb%' OR c.text LIKE '%sqlserver%' OR c.text LIKE '%mssql%') LIMIT 200",
  ).all() as { rootId: string; rel: string; text: string }[];
  for (const c of chunks) {
    const root = names.get(c.rootId);
    if (!root || grants.excludes().isExcludedPath(c.rel.split("/"))) continue;
    for (const m of c.text.matchAll(URL_RE)) {
      const engine = ENGINE[(m[1] as string).toLowerCase()];
      if (!engine) continue;
      const host = m[2] as string;
      const port = m[3] ? Number(m[3]) : undefined;
      const database = m[4];
      const k = `${engine}|${host}|${port ?? ""}|${database ?? ""}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ engine, source: `${root}/${c.rel}`, host, ...(port ? { port } : {}), ...(database ? { database } : {}), supported: false, note: "서버 DB. 비밀번호가 필요하고, 서버 DB 드라이버는 아직 없어 후보로만 보여 준다." });
    }
  }
  return out;
}
