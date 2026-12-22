import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { listItems, type ItemKind, type ItemStatus, type WorkItem } from "@drco/workmodel";
import { ensureAutonomySchema } from "./schema.js";

export type SectionId = "overdue" | "today" | "week" | "blocked" | "check" | "lens" | "external" | "changed";

export interface BriefingEntry {
  itemId: string;
  text: string;
  kind: ItemKind;
  owner: string | null;
  due: string | null;
  status: ItemStatus;
  flow: string | null;
  project: string | null;
  /** 왜 브리핑에 올랐는지 */
  reason: string;
  flags: string[];
  sources: { rootId: string; rel: string; loc: string | null; anchor: string }[];
  /** 외부 도구 항목의 주소(파일 출처 대신). 눌러서 브라우저로 연다 */
  links?: { label: string; url: string }[];
}

/** 외부 도구(Jira·GitHub 등)에서 온 항목. 커넥터 허브가 만들어 준다. */
export interface ExternalEntry {
  id: string;
  text: string;
  owner: string | null;
  due: string | null;
  /** 도구 이름(Jira 등) */
  source: string;
  project: string | null;
  reason: string;
  flags: string[];
  url: string;
  linkLabel: string;
  /** 번호·주소로 연결된 일 모델 항목 id */
  linkedItemIds: string[];
}

/** 직무 관점(페르소나 팩의 lens). 같은 일 모델을 어느 말에 주목해서 볼지 정한다. AI 를 부르지 않는다. */
export interface Lens {
  groups: { title: string; match: string[] }[];
}

export interface BriefingSection {
  id: SectionId;
  title: string;
  entries: BriefingEntry[];
}

export interface Briefing {
  forDate: string;
  preparedAt: string;
  me: string | null;
  sections: BriefingSection[];
  /** 만들 때의 모든 항목의 상태(다음 브리핑에서 "바뀐 것"을 가리는 기준) */
  snapshot: Record<string, string>;
  /** 알릴 만한 변화가 있는지 판단하는 해시(바뀐 것 구역은 뺀다) */
  hash: string;
}

const TITLES: Record<SectionId, string> = {
  overdue: "기한이 지났습니다",
  today: "오늘 마감",
  week: "이번 주 마감",
  blocked: "막힌 지점",
  check: "확인이 필요합니다",
  lens: "관점",
  external: "외부 도구에서 챙길 일",
  changed: "지난 브리핑 이후 바뀐 것",
};
const ORDER: SectionId[] = ["overdue", "today", "week", "blocked", "check", "lens", "external", "changed"];

const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

export interface BuildOptions {
  /** YYYY-MM-DD: 이 날짜를 "오늘"로 보고 만든다 */
  today: string;
  /** 내 이름. 있으면 내 일과 담당이 정해지지 않은 일만 올린다 */
  me?: string | null;
  previous?: Briefing | null;
  now?: Date;
  /** 직무 관점. 관점 구역을 "확인이 필요합니다" 다음에 더한다 */
  lens?: Lens | null;
  /** 외부 도구 항목(없으면 구역이 없다) */
  external?: ExternalEntry[] | null;
}

const sig = (i: WorkItem) => `${i.status}|${i.due ?? ""}|${i.text}`;

/**
 * 일 모델에서 브리핑을 만든다. AI 를 부르지 않는다. 모든 항목은 일 모델의 항목이며 출처가 붙어 있다.
 */
export function buildBriefing(db: DatabaseSync, o: BuildOptions): Briefing {
  const items = listItems(db);
  const me = o.me ?? null;
  const mine = (i: WorkItem) => !me || i.owner === me || i.owner === null;
  const entryOf = (i: WorkItem, reason: string): BriefingEntry => ({
    itemId: i.id, text: i.text, kind: i.kind, owner: i.owner, due: i.due, status: i.status, flow: i.flow, project: i.project, reason, flags: i.flags,
    sources: i.sources.map((s) => ({ rootId: s.rootId, rel: s.rel, loc: s.loc, anchor: s.anchor })),
  });
  const week = 7;
  const placed = new Set<string>();
  const sections = new Map<SectionId, BriefingEntry[]>(ORDER.map((id) => [id, []]));
  const put = (id: SectionId, i: WorkItem, reason: string) => {
    sections.get(id)!.push(entryOf(i, reason));
    if (id !== "changed") placed.add(i.id);
  };

  const open = items.filter((i) => i.status !== "done_verified" && mine(i));
  const byDue = [...open].sort((a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999") || a.text.localeCompare(b.text));
  for (const i of byDue) {
    if (!i.due) continue;
    const d = dayDiff(i.due, o.today);
    if (d < 0) put("overdue", i, `기한 ${i.due}, ${-d}일 지남`);
    else if (d === 0) put("today", i, `오늘(${i.due}) 마감`);
    else if (d <= week) put("week", i, `기한 ${i.due}, ${d}일 남음`);
  }
  for (const i of open) if (i.kind === "blocker" && !placed.has(i.id)) put("blocked", i, "진행을 막는 일");
  for (const i of open) {
    if (placed.has(i.id)) continue;
    if (i.status === "reopened") put("check", i, "완료로 적혀 있으나 반증이 있어 다시 열림");
    else if (i.status === "claimed_unverified") put("check", i, "완료로 적혀 있으나 확인하지 못함(추정)");
  }
  const lensSecs: BriefingSection[] = [];
  for (const g of o.lens?.groups ?? []) {
    const words = g.match.map((w) => w.toLowerCase());
    const hits: { i: WorkItem; w: string }[] = [];
    for (const i of open) {
      const hay = [i.text, i.flow ?? "", i.project ?? "", ...i.sources.map((s) => s.anchor)].join(" ").toLowerCase();
      const w = words.find((x) => hay.includes(x));
      if (w) hits.push({ i, w });
    }
    hits.sort((a, b) => (a.i.due ?? "9999").localeCompare(b.i.due ?? "9999") || a.i.text.localeCompare(b.i.text));
    if (hits.length) lensSecs.push({ id: "lens", title: g.title, entries: hits.slice(0, 10).map(({ i, w }) => entryOf(i, `관점 "${w}"`)) });
  }
  if (o.previous) {
    for (const i of items.filter(mine)) {
      const was = o.previous.snapshot[i.id];
      if (was === undefined) put("changed", i, "새로 생김");
      else if (was !== sig(i)) put("changed", i, `바뀜: ${was.split("|")[0]} → ${i.status}`);
    }
  }

  const extEntries: BriefingEntry[] = (o.external ?? []).map((e) => ({
    itemId: e.id, text: e.text, kind: "todo", owner: e.owner, due: e.due, status: "open", flow: e.source, project: e.project, reason: e.reason, flags: e.flags, sources: [],
    links: [{ label: e.linkLabel, url: e.url }],
  }));
  const secs: BriefingSection[] = ORDER.flatMap((id) => (id === "lens" ? lensSecs : id === "external" ? (extEntries.length ? [{ id, title: TITLES.external, entries: extEntries }] : []) : [{ id, title: TITLES[id], entries: sections.get(id)! }])).filter((s) => s.entries.length > 0);
  const hash = createHash("sha1")
    .update(JSON.stringify(secs.filter((s) => s.id !== "changed").map((s) => [s.id, s.entries.map((e) => [e.itemId, e.status, e.due])])))
    .digest("hex");
  return {
    forDate: o.today, preparedAt: (o.now ?? new Date()).toISOString(), me, sections: secs,
    snapshot: Object.fromEntries(items.map((i) => [i.id, sig(i)])), hash,
  };
}

/** 가장 최근에 저장한 브리핑(없으면 null). 읽기만 하고 만들지 않는다. */
export function latestBriefing(db: DatabaseSync): { id: number; briefing: Briefing; createdAt: string } | null {
  ensureAutonomySchema(db);
  const r = db.prepare("SELECT id, body, created_at AS at FROM feed_posts WHERE kind = 'briefing' ORDER BY id DESC LIMIT 1").get() as { id: number; body: string; at: string } | undefined;
  return r ? { id: r.id, briefing: JSON.parse(r.body) as Briefing, createdAt: r.at } : null;
}
