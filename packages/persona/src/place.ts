import type { DatabaseSync } from "node:sqlite";
import type { Lens } from "@drco/autonomy";
import { tokenize } from "@drco/map";
import type { GrantStore } from "@drco/workspace";
import type { Pack } from "./pack.js";
import { ensurePersonaSchema } from "./schema.js";

export interface Placement {
  packId: string;
  agentId: string;
  agentName: string;
  role: string;
  unitType: "code" | "documents" | "database" | "folder";
  rootId: string;
  rel: string;
  unitName: string;
  reason: string;
}

export interface DbUnit {
  id: string;
  name: string;
  shown: string;
  rootId: string;
  rel: string;
}

interface Unit {
  type: Placement["unitType"];
  rootId: string;
  rel: string;
  name: string;
}

/** 단어 중 하나라도 적힌 문서의 (root, rel) 목록 */
function filesMentioning(db: DatabaseSync, words: string[]): { rootId: string; rel: string }[] {
  const seen = new Map<number, { rootId: string; rel: string }>();
  const q = db.prepare("SELECT DISTINCT f.id id, f.root_id rootId, f.rel_path rel FROM chunk_fts JOIN chunks c ON c.id = chunk_fts.rowid JOIN files f ON f.id = c.file_id WHERE chunk_fts MATCH ? AND f.status = 'indexed'");
  for (const w of words) {
    const toks = [...new Set(tokenize(w))].slice(0, 6);
    if (!toks.length) continue;
    try {
      for (const r of q.all(toks.map((t) => `"${t.replace(/"/g, "")}"`).join(" AND ")) as { id: number; rootId: string; rel: string }[]) seen.set(r.id, { rootId: r.rootId, rel: r.rel });
    } catch { /* 검색어 오류는 건너뛴다 */ }
  }
  return [...seen.values()];
}

const inUnit = (u: Unit, f: { rootId: string; rel: string }) => f.rootId === u.rootId && (u.rel === "" || f.rel === u.rel || f.rel.startsWith(u.rel + "/"));

/**
 * 팩의 에이전트를 탐색이 찾아낸 영역(코드 프로젝트·문서 묶음·연결한 DB·허락한 폴더)에 배치한다. 규칙만 쓰고 AI 를 부르지 않는다.
 * `when` 이 있으면 그 영역 안에서 낱말이 적힌 문서가 `min_files` 개 이상일 때만 배치한다.
 */
export function placeAgents(db: DatabaseSync, grants: GrantStore, packs: Pack[], dbs: DbUnit[] = []): Placement[] {
  const roots = new Map(grants.list().map((g) => [g.id, g.name]));
  const projects = db.prepare("SELECT root_id rootId, rel_path rel, name, kind FROM projects ORDER BY root_id, rel_path").all() as { rootId: string; rel: string; name: string; kind: string }[];
  const units: Unit[] = [
    ...projects.filter((p) => roots.has(p.rootId)).map((p) => ({ type: (p.kind === "code" ? "code" : "documents") as Unit["type"], rootId: p.rootId, rel: p.rel, name: `${roots.get(p.rootId)}/${p.rel}` })),
    ...dbs.map((d) => ({ type: "database" as const, rootId: d.rootId, rel: d.rel, name: d.shown })),
    ...[...roots].map(([id, name]) => ({ type: "folder" as const, rootId: id, rel: "", name })),
  ];
  const out: Placement[] = [];
  const mention = new Map<string, { rootId: string; rel: string }[]>();
  for (const p of packs) {
    for (const a of p.agents) {
      for (const u of units.filter((x) => x.type === a.applies_to)) {
        let reason = "";
        if (a.when?.text_words?.length) {
          const k = a.when.text_words.join("|");
          const files = mention.get(k) ?? (mention.set(k, filesMentioning(db, a.when.text_words)), mention.get(k) as { rootId: string; rel: string }[]);
          const n = files.filter((f) => inUnit(u, f)).length;
          if (n < (a.when.min_files ?? 1)) continue;
          reason = `'${a.when.text_words.join("·")}'가 적힌 문서 ${n}개`;
        } else {
          reason = u.type === "code" ? "코드 프로젝트" : u.type === "documents" ? "문서 묶음" : u.type === "database" ? "연결한 DB" : "허락한 폴더";
        }
        out.push({ packId: p.id, agentId: a.id, agentName: a.name, role: a.role, unitType: u.type, rootId: u.rootId, rel: u.rel, unitName: u.name, reason });
      }
    }
  }
  return out;
}

/** 선택한 팩과 그에 따른 배치를 저장한다(이전 것은 지운다). */
export function applyPacks(db: DatabaseSync, grants: GrantStore, allPacks: Pack[], ids: string[], dbs: DbUnit[] = [], now = new Date()): { applied: Pack[]; placements: Placement[] } {
  ensurePersonaSchema(db);
  const applied = ids.map((i) => allPacks.find((p) => p.id === i)).filter((p): p is Pack => !!p);
  const placements = placeAgents(db, grants, applied, dbs);
  db.exec("DELETE FROM agent_placements");
  const ins = db.prepare("INSERT INTO agent_placements (pack_id, agent_id, agent_name, role, unit_type, root_id, rel_path, unit_name, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const x of placements) ins.run(x.packId, x.agentId, x.agentName, x.role, x.unitType, x.rootId, x.rel, x.unitName, x.reason);
  db.prepare("INSERT OR REPLACE INTO persona_selection (id, pack_ids, applied_at) VALUES (1, ?, ?)").run(JSON.stringify(applied.map((p) => p.id)), now.toISOString());
  return { applied, placements };
}

export function selectedPackIds(db: DatabaseSync): string[] | null {
  ensurePersonaSchema(db);
  const r = db.prepare("SELECT pack_ids FROM persona_selection WHERE id = 1").get() as { pack_ids: string } | undefined;
  return r ? (JSON.parse(r.pack_ids) as string[]) : null;
}

export function storedPlacements(db: DatabaseSync): Placement[] {
  ensurePersonaSchema(db);
  return (db.prepare("SELECT * FROM agent_placements ORDER BY id").all() as Record<string, unknown>[]).map((r) => ({
    packId: String(r.pack_id), agentId: String(r.agent_id), agentName: String(r.agent_name), role: String(r.role), unitType: r.unit_type as Placement["unitType"],
    rootId: String(r.root_id), rel: String(r.rel_path), unitName: String(r.unit_name), reason: String(r.reason),
  }));
}

/** 선택한 팩들의 브리핑 관점. 팩 이름을 구역 제목 앞에 붙인다. */
export function lensOf(packs: Pack[]): Lens | null {
  const groups = packs.flatMap((p) => (p.lens?.groups ?? []).map((g) => ({ title: `${p.lens?.title ?? p.name}: ${g.title}`, match: g.match })));
  return groups.length ? { groups } : null;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

/** 대화의 시스템 지시문에 덧붙이는 글: 페르소나와 배치된 에이전트 */
export function personaPrompt(packs: Pack[], placements: Placement[]): string | null {
  if (packs.length === 0) return null;
  const lines = ["The user chose these role packs. Follow their persona (tone, judgement criteria, vocabulary) when you answer and when you decide what matters:"];
  for (const p of packs) lines.push(`## ${p.name}\n${clip(p.persona, 1400)}`);
  if (placements.length) {
    lines.push("Agents assigned to the user's areas (use their role as your lens when the question concerns that area):");
    for (const x of placements.slice(0, 20)) lines.push(`- ${x.agentName} @ ${x.unitName}: ${clip(x.role, 160)}`);
  }
  return lines.join("\n");
}
