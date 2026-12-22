import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ExtractedItem, ItemKind } from "./extractor.js";
import { ensureWorkSchema } from "./schema.js";
import { dice, norm } from "./text.js";
import { checkSource, type Chunk } from "./verify-source.js";

export type ItemStatus = "open" | "claimed" | "done_verified" | "reopened" | "claimed_unverified";

export interface Mention {
  rootId: string;
  rel: string;
  contentHash: string;
  project: string | null;
  loc: string | null;
  anchor: string;
  sourceState: "verified" | "estimate";
  status: "open" | "claimed_done";
}

export interface Candidate {
  id: string;
  rootId: string;
  kind: ItemKind;
  text: string;
  owner: string | null;
  due: string | null;
  flow: string | null;
  project: string | null;
  mentions: Mention[];
  flags: string[];
  /** 완료 주장이 있어 검증기를 거쳐야 하는가 */
  needsVerification: boolean;
  /** 같은 항목을 한쪽은 열려 있다, 다른 쪽은 끝났다고 적은 경우 */
  conflict: boolean;
  /** 검증 결과 캐시 키: 항목 글과 근거 파일 내용이 같으면 같다 */
  claimKey: string;
  status: ItemStatus;
}

export interface BuildResult {
  candidates: Candidate[];
  /** 원문에서 근거를 찾지 못해 버린 항목 수 */
  rejected: number;
  /** 모양이 틀려 버린 항목 수는 추출 단계에서 센다 */
  mentions: number;
}

const sha = (s: string) => createHash("sha1").update(s).digest("hex");

interface RawMention extends Mention {
  kind: ItemKind;
  text: string;
  owner: string | null;
  due: string | null;
  flow: string | null;
  flags: string[];
}

const SAME_KIND = 0.55;
const CROSS_KIND = 0.4;

function compatible(a: RawMention, b: RawMention, thr: number): boolean {
  if (a.due && b.due && a.due !== b.due) return false;
  // 한 문서의 서로 다른 줄은 서로 다른 일감이다. "X API 구현" 같은 틀에 박힌 제목은 글이 비슷해 보여
  // 체크리스트의 다른 줄(예: 아직 끝나지 않은 일)이 끝난 일에 딸려 들어가던 것을 막는다(11단계 재확인에서 발견).
  const sameFile = a.rootId === b.rootId && a.rel === b.rel;
  if (sameFile && a.kind === b.kind && norm(a.anchor) !== norm(b.anchor)) return false;
  const sim = dice(a.text, b.text);
  if (a.kind === b.kind) return sim >= thr;
  const pair = new Set([a.kind, b.kind]);
  if (pair.has("blocker")) return false;
  return !!a.due && a.due === b.due && sim >= CROSS_KIND; // 할 일과 일정(마일스톤)은 같은 날짜·비슷한 글이면 한 항목
}

/**
 * 추출 결과(파일별 캐시)를 읽어 근거를 원문에서 다시 확인하고, 중복을 합쳐 항목 후보를 만든다.
 * AI 를 부르지 않는다. 같은 입력이면 항상 같은 결과다.
 */
export function buildCandidates(db: DatabaseSync, promptVersion: string, today: string): BuildResult {
  ensureWorkSchema(db);
  const year = Number(today.slice(0, 4));
  const files = db
    .prepare(
      `SELECT f.id, f.root_id AS rootId, f.rel_path AS rel, f.content_hash AS hash, p.rel_path AS project, e.json
       FROM files f JOIN extractions e ON e.content_hash = f.content_hash AND e.prompt_version = ?
       LEFT JOIN projects p ON p.id = f.project_id
       WHERE f.status = 'indexed' ORDER BY f.root_id, f.rel_path`,
    )
    .all(promptVersion) as { id: number; rootId: string; rel: string; hash: string; project: string | null; json: string }[];
  const chunkQ = db.prepare("SELECT loc, text FROM chunks WHERE file_id = ? ORDER BY ord");

  const raws: RawMention[] = [];
  let rejected = 0;
  for (const f of files) {
    const items = (JSON.parse(f.json) as { items: ExtractedItem[] }).items;
    if (items.length === 0) continue;
    const chunks = chunkQ.all(f.id) as unknown as Chunk[];
    for (const it of items) {
      const chk = checkSource(it, chunks, year);
      if (chk.state === "rejected") {
        rejected++;
        continue;
      }
      raws.push({
        rootId: f.rootId, rel: f.rel, contentHash: f.hash, project: f.project, loc: chk.loc, anchor: chk.anchor, sourceState: chk.state,
        status: it.status, kind: it.kind, text: it.text.trim(), owner: chk.owner, due: chk.due, flow: it.flow, flags: chk.flags,
      });
    }
  }

  // 결정적 순서: 종류, 경로, 위치
  const order = { todo: 0, milestone: 1, blocker: 2 } as const;
  raws.sort((a, b) => order[a.kind] - order[b.kind] || a.rel.localeCompare(b.rel) || (a.loc ?? "").localeCompare(b.loc ?? "", "ko", { numeric: true }));

  const clusters: { head: RawMention; members: RawMention[] }[] = [];
  for (const m of raws) {
    const hit = clusters.find((c) => c.members.some((x) => compatible(x, m, SAME_KIND)));
    if (hit) hit.members.push(m);
    else clusters.push({ head: m, members: [m] });
  }

  const candidates: Candidate[] = clusters.map(({ head, members }) => {
    const todo = members.find((m) => m.kind === "todo");
    const primary = todo ?? head;
    const kind: ItemKind = members.some((m) => m.kind === "todo") ? "todo" : primary.kind;
    const due = members.find((m) => m.due)?.due ?? null;
    const owner = members.find((m) => m.owner)?.owner ?? null;
    const flows = members.map((m) => m.flow).filter((x): x is string => !!x);
    const flow = flows.length ? ([...new Set(flows)].sort((a, b) => flows.filter((x) => x === b).length - flows.filter((x) => x === a).length)[0] ?? null) : null;
    const hasDone = members.some((m) => m.status === "claimed_done");
    const hasOpen = members.some((m) => m.status === "open");
    const flags = [...new Set(members.flatMap((m) => m.flags))];
    if (members.some((m) => m.sourceState === "estimate")) flags.push("일부 근거는 추정");
    const mentions: Mention[] = members.map(({ rootId, rel, contentHash, project, loc, anchor, sourceState, status }) => ({ rootId, rel, contentHash, project, loc, anchor, sourceState, status }));
    const id = `w_${sha(`${kind}|${norm(primary.text)}`).slice(0, 12)}`;
    const claimKey = sha([id, ...mentions.map((m) => `${m.rel}|${m.contentHash}|${m.status}`).sort()].join("\n"));
    return {
      id, rootId: primary.rootId, kind, text: primary.text, owner, due, flow, project: primary.project, mentions, flags: [...new Set(flags)],
      needsVerification: hasDone, conflict: hasDone && hasOpen, claimKey, status: hasDone ? "claimed" : "open",
    };
  });
  // 같은 id(같은 종류·같은 글)가 겹치면 합친다. 한 문서의 서로 다른 줄에 같은 글이 있을 때(한쪽은 [ ], 한쪽은 [x]) 생긴다.
  // 합친 뒤에는 상태·검증 필요 여부·검증 캐시 키를 합친 언급 전체로 다시 정한다(먼저 온 쪽 것만 남지 않게).
  const byId = new Map<string, Candidate>();
  for (const c of candidates) {
    const e = byId.get(c.id);
    if (!e) { byId.set(c.id, c); continue; }
    e.mentions.push(...c.mentions);
    const hasDone = e.mentions.some((m) => m.status === "claimed_done");
    const hasOpen = e.mentions.some((m) => m.status === "open");
    e.needsVerification = hasDone;
    e.conflict = hasDone && hasOpen;
    e.status = hasDone ? "claimed" : "open";
    e.due = e.due ?? c.due;
    e.owner = e.owner ?? c.owner;
    e.flags = [...new Set([...e.flags, ...c.flags])];
    e.claimKey = sha([e.id, ...e.mentions.map((m) => `${m.rel}|${m.contentHash}|${m.status}`).sort()].join("\n"));
  }
  return { candidates: [...byId.values()], rejected, mentions: raws.length };
}
