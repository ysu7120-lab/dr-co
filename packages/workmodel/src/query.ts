import type { DatabaseSync } from "node:sqlite";
import type { ItemKind } from "./extractor.js";
import type { ItemStatus } from "./build.js";
import { ensureWorkSchema } from "./schema.js";

export interface WorkItem {
  id: string;
  kind: ItemKind;
  text: string;
  owner: string | null;
  due: string | null;
  status: ItemStatus;
  flow: string | null;
  project: string | null;
  flags: string[];
  note: string | null;
  sources: { rootId: string; rel: string; loc: string | null; anchor: string; state: string; mentionStatus: string }[];
}

export interface ListFilter {
  kind?: ItemKind;
  status?: ItemStatus;
  project?: string;
  owner?: string;
}

export function listItems(db: DatabaseSync, f: ListFilter = {}): WorkItem[] {
  ensureWorkSchema(db);
  const rows = db.prepare("SELECT * FROM work_items ORDER BY project, flow, due IS NULL, due, text").all() as Record<string, string | null | undefined>[];
  const srcQ = db.prepare("SELECT root_id AS rootId, rel_path AS rel, loc, anchor, state, mention_status AS mentionStatus FROM work_item_sources WHERE item_id = ? ORDER BY rel_path, loc");
  const out: WorkItem[] = [];
  for (const r of rows) {
    if (f.kind && r.kind !== f.kind) continue;
    if (f.status && r.status !== f.status) continue;
    if (f.project && r.project !== f.project) continue;
    if (f.owner && r.owner !== f.owner) continue;
    out.push({
      id: String(r.id), kind: r.kind as ItemKind, text: String(r.text), owner: r.owner ?? null, due: r.due ?? null, status: r.status as ItemStatus, flow: r.flow ?? null, project: r.project ?? null,
      flags: JSON.parse(String(r.flags)) as string[], note: r.note ?? null, sources: srcQ.all(String(r.id)) as WorkItem["sources"],
    });
  }
  return out;
}

export interface WorkTree {
  projects: { project: string; flows: { flow: string; items: WorkItem[] }[] }[];
}

/** 프로젝트 → 진행 중인 흐름 → 항목 */
export function workTree(db: DatabaseSync): WorkTree {
  const byProject = new Map<string, Map<string, WorkItem[]>>();
  for (const it of listItems(db)) {
    const p = it.project ?? "(프로젝트 밖)";
    const fl = it.flow ?? "(기타)";
    const m = byProject.get(p) ?? byProject.set(p, new Map()).get(p)!;
    (m.get(fl) ?? m.set(fl, []).get(fl)!).push(it);
  }
  return { projects: [...byProject].map(([project, flows]) => ({ project, flows: [...flows].map(([flow, items]) => ({ flow, items })) })) };
}

/** 마감이 있는 항목(할 일·일정·막힌 지점 모두) */
export function deadlines(db: DatabaseSync): WorkItem[] {
  return listItems(db).filter((i) => i.due).sort((a, b) => (a.due as string).localeCompare(b.due as string));
}
