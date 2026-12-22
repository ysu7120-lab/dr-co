import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { buildBriefing, latestBriefing, type Briefing, type ExternalEntry, type Lens } from "./briefing.js";
import { ensureAutonomySchema } from "./schema.js";

export type PostKind = "briefing" | "change" | "problem";

export interface FeedPost {
  id: number;
  kind: PostKind;
  forDate: string | null;
  createdAt: string;
  title: string;
  body: unknown;
  urgent: boolean;
  seen: boolean;
  notified: boolean;
}

export const sha = (s: string) => createHash("sha1").update(s).digest("hex");

/**
 * 같은 종류의 가장 최근 글과 내용이 같으면 올리지 않는다(침묵 규칙). 올렸으면 id 를 돌려준다.
 */
export function postIfNew(
  db: DatabaseSync,
  p: { kind: PostKind; forDate?: string; title: string; body: unknown; hash: string; urgent?: boolean; now?: Date },
): number | null {
  ensureAutonomySchema(db);
  const last = db.prepare("SELECT content_hash AS h FROM feed_posts WHERE kind = ? ORDER BY id DESC LIMIT 1").get(p.kind) as { h: string } | undefined;
  if (last?.h === p.hash) return null;
  const r = db
    .prepare("INSERT INTO feed_posts (kind, for_date, created_at, title, body, content_hash, urgent) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(p.kind, p.forDate ?? null, (p.now ?? new Date()).toISOString(), p.title, JSON.stringify(p.body), p.hash, p.urgent ? 1 : 0);
  return Number(r.lastInsertRowid);
}

export function listFeed(db: DatabaseSync, o: { limit?: number; unseenOnly?: boolean; kind?: PostKind } = {}): FeedPost[] {
  ensureAutonomySchema(db);
  const rows = db
    .prepare(`SELECT * FROM feed_posts WHERE (? = 0 OR seen = 0) AND (? IS NULL OR kind = ?) ORDER BY id DESC LIMIT ?`)
    .all(o.unseenOnly ? 1 : 0, o.kind ?? null, o.kind ?? null, o.limit ?? 50) as Record<string, unknown>[];
  return rows.map((r) => ({
    id: Number(r.id), kind: r.kind as PostKind, forDate: (r.for_date as string | null) ?? null, createdAt: String(r.created_at), title: String(r.title),
    body: JSON.parse(String(r.body)), urgent: Number(r.urgent) === 1, seen: Number(r.seen) === 1, notified: Number(r.notified) === 1,
  }));
}

export function markSeen(db: DatabaseSync, ids: number[]): void {
  const q = db.prepare("UPDATE feed_posts SET seen = 1 WHERE id = ?");
  for (const id of ids) q.run(id);
}

export function unseenCount(db: DatabaseSync): number {
  ensureAutonomySchema(db);
  return (db.prepare("SELECT count(*) n FROM feed_posts WHERE seen = 0").get() as { n: number }).n;
}

export interface Notifier {
  notify(n: { title: string; body: string; postId: number }): void;
}

export interface NotifyPolicy {
  /** 하루에 올리는 알림 수 상한 */
  maxPerDay: number;
  /** 이 시간 사이에는 알림을 올리지 않고 피드에서 기다린다. "HH:MM" */
  quietFrom: string;
  quietTo: string;
}

export const DEFAULT_NOTIFY: NotifyPolicy = { maxPerDay: 3, quietFrom: "22:00", quietTo: "07:30" };

const hm = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
export function inQuietHours(d: Date, p: NotifyPolicy): boolean {
  const t = hm(d);
  return p.quietFrom <= p.quietTo ? t >= p.quietFrom && t < p.quietTo : t >= p.quietFrom || t < p.quietTo;
}

/** 급한 글만, 조용한 시간 밖에서, 하루 상한 안에서 알림으로 올린다. 올렸으면 true. */
export function notifyIfUrgent(db: DatabaseSync, postId: number, n: Notifier, now: Date, policy: NotifyPolicy = DEFAULT_NOTIFY): boolean {
  const p = db.prepare("SELECT title, urgent, notified, body, kind FROM feed_posts WHERE id = ?").get(postId) as { title: string; urgent: number; notified: number; body: string; kind: string } | undefined;
  if (!p || !p.urgent || p.notified) return false;
  if (inQuietHours(now, policy)) return false;
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const sent = (db.prepare("SELECT count(*) n FROM feed_posts WHERE notified = 1 AND created_at >= ?").get(dayStart.toISOString()) as { n: number }).n;
  if (sent >= policy.maxPerDay) return false;
  db.prepare("UPDATE feed_posts SET notified = 1 WHERE id = ?").run(postId);
  n.notify({ title: p.title, body: bodyPreview(p.kind, JSON.parse(p.body)), postId });
  return true;
}

function bodyPreview(kind: string, body: { sections?: { title: string; entries: { text: string }[] }[]; entries?: { text: string }[] }): string {
  if (kind === "briefing") return (body.sections ?? []).slice(0, 2).map((s) => `${s.title}: ${s.entries.slice(0, 2).map((e) => e.text).join(", ")}`).join("\n");
  return (body.entries ?? []).slice(0, 3).map((e) => e.text).join("\n");
}

/** 브리핑을 만들어 저장한다(AI 호출 없음). 알릴 만한 변화가 없으면 올리지 않는다. */
export function prepareBriefing(db: DatabaseSync, o: { today: string; me?: string | null; now?: Date; lens?: Lens | null; external?: ExternalEntry[] | null }): { posted: number | null; briefing: Briefing; urgent: boolean } {
  const prev = latestBriefing(db)?.briefing ?? null;
  const b = buildBriefing(db, { today: o.today, me: o.me, previous: prev, now: o.now, lens: o.lens, external: o.external });
  const urgent = b.sections.some((s) => s.id === "overdue" || s.id === "today" || s.id === "check");
  const nEntries = b.sections.filter((s) => s.id !== "changed").reduce((n, s) => n + s.entries.length, 0);
  const posted = postIfNew(db, {
    kind: "briefing", forDate: o.today, title: nEntries ? `${o.today} 브리핑: 챙길 일 ${nEntries}개` : `${o.today} 브리핑: 챙길 일 없음`,
    body: b, hash: b.hash, urgent: urgent && (prev === null || prev.hash !== b.hash), now: o.now,
  });
  // 알릴 만한 변화가 없어 새 글을 올리지 않았더라도, 저장된 브리핑의 날짜와 "N일 지남" 같은 글은 오늘 기준으로 맞춰 둔다
  // (새 글·알림은 만들지 않는다. 화면에 어제 계산한 날수가 남지 않게 하는 것뿐이다).
  if (posted === null) {
    const last = latestBriefing(db);
    if (last && last.briefing.hash === b.hash && last.briefing.forDate !== b.forDate) db.prepare("UPDATE feed_posts SET body = ?, for_date = ? WHERE id = ?").run(JSON.stringify(b), o.today, last.id);
  }
  return { posted, briefing: b, urgent };
}
