import type { DatabaseSync } from "node:sqlite";
import { prepareBriefing, type Briefing, type ExternalEntry, type Lens } from "@drco/autonomy";
import { ensureWorkSchema, refreshWorkModel, type Extractor } from "@drco/workmodel";
import type { Placement } from "./place.js";

export interface FirstBriefingResult {
  /** 읽은(추출한) 파일 수 */
  read: number;
  failed: number;
  items: number;
  /** 아직 읽지 않고 남겨 둔 읽을 만한 파일 수(유휴 때 이어서 읽는다) */
  remaining: number;
  briefing: Briefing;
  posted: number | null;
  ms: number;
}

const SKIP = new Set(["log", "lock"]);

/**
 * 온보딩 끝에서 첫 브리핑을 빨리 만든다. 모든 파일을 읽지 않고, 배치된 영역의 문서를 최근 것부터 `maxFiles` 개만 읽는다.
 * 완료 주장 검증은 하지 않는다(비싸다). 검증하지 못한 완료 주장은 브리핑의 "확인이 필요합니다"에 나오고, 나머지 파일과 검증은 유휴 때 이어서 한다.
 */
export async function runFirstBriefing(o: {
  db: DatabaseSync;
  extractor: Extractor;
  today: string;
  me?: string | null;
  lens?: Lens | null;
  external?: ExternalEntry[] | null;
  placements?: Placement[];
  maxFiles?: number;
  concurrency?: number;
  now?: () => Date;
  onProgress?: (text: string) => void;
}): Promise<FirstBriefingResult> {
  const t0 = Date.now();
  ensureWorkSchema(o.db);
  const max = o.maxFiles ?? 15;
  const pv = o.extractor.promptVersion;
  const rows = o.db
    .prepare(
      `SELECT f.content_hash h, f.root_id rootId, f.rel_path rel, f.ext ext FROM files f
       WHERE f.status = 'indexed' AND f.content_hash IS NOT NULL AND f.text_len >= 80 AND f.kind != 'sqlite'
         AND NOT EXISTS (SELECT 1 FROM extractions e WHERE e.content_hash = f.content_hash AND e.prompt_version = ?)
       ORDER BY f.mtime_ms DESC`,
    )
    .all(pv) as { h: string; rootId: string; rel: string; ext: string }[];
  const cand = rows.filter((r) => !SKIP.has(r.ext));
  const placed = o.placements ?? [];
  const inPlaced = (r: { rootId: string; rel: string }) => placed.some((p) => (p.unitType === "code" || p.unitType === "documents") && p.rootId === r.rootId && (p.rel === "" || r.rel === p.rel || r.rel.startsWith(p.rel + "/")));
  // 배치된 영역의 문서를 먼저(각각 최근 순), 나머지는 그 뒤
  const ordered = [...cand.filter(inPlaced), ...cand.filter((r) => !inPlaced(r))];
  const allow = new Set<string>();
  for (const r of ordered) if (allow.size < max) allow.add(r.h);
  o.onProgress?.(`문서 ${allow.size}개를 읽는 중`);
  const r = await refreshWorkModel(o.db, { extractor: o.extractor, today: o.today, concurrency: o.concurrency ?? 3, trigger: "onboarding", shouldExtract: (f) => allow.has(f.hash) });
  o.onProgress?.("브리핑 만드는 중");
  const b = prepareBriefing(o.db, { today: o.today, me: o.me, now: o.now?.(), lens: o.lens, external: o.external });
  return {
    read: r.extractCalls, failed: r.extractFailed, items: r.items, remaining: Math.max(0, new Set(cand.map((x) => x.h)).size - allow.size),
    briefing: b.briefing, posted: b.posted, ms: Date.now() - t0,
  };
}
