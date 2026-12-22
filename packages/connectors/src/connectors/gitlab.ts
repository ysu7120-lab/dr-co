import type { ConnectorImpl, ConnectorCtx, ExternalItem } from "../types.js";
import { capCursor, daysAgoIso, maxIso, strip, trimUrl } from "./util.js";

const base = (ctx: ConnectorCtx) => {
  if (!ctx.cfg.baseUrl) throw new Error("GitLab 서버 주소가 없다");
  return trimUrl(ctx.cfg.baseUrl) + "/api/v4";
};
const hdr = (ctx: ConnectorCtx, t: string): Record<string, string> => (ctx.cfg.auth === "oauth" ? { authorization: `Bearer ${t}` } : { "private-token": t });

interface GlItem {
  id: number; iid: number; project_id: number; title: string; description?: string | null; state: string; web_url: string; updated_at: string; due_date?: string | null;
  assignees?: { username: string }[]; assignee?: { username: string } | null; labels?: string[]; references?: { full?: string }; draft?: boolean; work_in_progress?: boolean; reviewers?: { username: string }[];
}

function toItem(i: GlItem, mr: boolean, who: string | null, review: boolean): ExternalItem {
  const full = i.references?.full ?? `${i.project_id}${mr ? "!" : "#"}${i.iid}`;
  const asg = [i.assignee?.username, ...(i.assignees ?? []).map((a) => a.username)].filter((x): x is string => !!x);
  return {
    extId: `gitlab:${mr ? "mr" : "issue"}:${i.id}`, kind: mr ? "pr" : "issue", key: full, title: i.title, text: strip(i.description), url: i.web_url,
    status: i.state, open: i.state === "opened" || i.state === "locked", assignee: asg[0] ?? null, due: i.due_date ?? null, updatedAt: i.updated_at,
    project: full.includes("!") ? full.split("!")[0] ?? null : full.split("#")[0] ?? null, labels: [...(i.labels ?? []), ...(review ? ["리뷰 요청"] : [])], mine: review || (!!who && asg.includes(who)),
  };
}

async function pages(ctx: ConnectorCtx, h: Record<string, string>, url: string): Promise<{ list: GlItem[]; requests: number; truncated: boolean }> {
  const out: GlItem[] = [];
  let requests = 0;
  let truncated = true; // 쪽 수 상한까지 돌고도 다음 쪽이 남아 있으면 다 받지 못한 것이다
  for (let p = 1; p <= 20; p++) {
    const r = await ctx.http.get(`${url}${url.includes("?") ? "&" : "?"}per_page=50&page=${p}`, h);
    requests++;
    out.push(...(r.data as GlItem[]));
    if (!r.headers.get("x-next-page")) { truncated = false; break; }
  }
  return { list: out, requests, truncated };
}

export const gitlab: ConnectorImpl = {
  kind: "gitlab",
  label: "GitLab",
  async health(ctx) {
    const r = await ctx.http.get(`${base(ctx)}/user`, hdr(ctx, await ctx.token()));
    return { who: (r.data as { username: string }).username };
  },
  async sync(ctx, cursor) {
    const h = hdr(ctx, await ctx.token());
    const since = encodeURIComponent(cursor ?? daysAgoIso(ctx.now, ctx.cfg.initialDays ?? 30));
    const me = await ctx.http.get(`${base(ctx)}/user`, h);
    const uid = (me.data as { id: number }).id;
    let requests = 1;
    const byId = new Map<string, ExternalItem>();
    let newest = cursor;
    let truncatedAt: string | null = null;
    const run = async (url: string, mr: boolean, review = false) => {
      const r = await pages(ctx, h, url);
      requests += r.requests;
      const last = r.list.at(-1)?.updated_at;
      if (r.truncated && last && (truncatedAt === null || last < truncatedAt)) truncatedAt = last;
      for (const i of r.list) {
        const it = toItem(i, mr, ctx.who, review);
        const prev = byId.get(it.extId);
        byId.set(it.extId, prev ? { ...it, mine: it.mine || prev.mine, labels: [...new Set([...it.labels, ...prev.labels])] } : it);
        newest = maxIso(newest, i.updated_at);
      }
    };
    await run(`${base(ctx)}/issues?scope=assigned_to_me&state=all&updated_after=${since}&order_by=updated_at&sort=asc`, false);
    await run(`${base(ctx)}/issues?scope=created_by_me&state=all&updated_after=${since}&order_by=updated_at&sort=asc`, false);
    await run(`${base(ctx)}/merge_requests?scope=assigned_to_me&state=all&updated_after=${since}&order_by=updated_at&sort=asc`, true);
    await run(`${base(ctx)}/merge_requests?scope=all&reviewer_id=${uid}&state=opened&updated_after=${since}&order_by=updated_at&sort=asc`, true, true);
    return { items: [...byId.values()], cursor: capCursor(newest, truncatedAt) ?? ctx.now.toISOString(), requests };
  },
  async act(ctx, a, item) {
    if (!item) throw new Error("대상 항목을 찾지 못했다");
    const m = /^gitlab:(mr|issue):(\d+)$/.exec(item.extId);
    if (!m) throw new Error("대상 형식이 맞지 않는다");
    // 항목의 web_url 에서 프로젝트 경로를 얻어 쓴다(거울에 있는 주소만 쓴다)
    const u = new URL(item.url);
    const proj = u.pathname.split("/-/")[0]?.replace(/^\//, "") ?? "";
    const iid = u.pathname.split("/").pop() ?? "";
    const kind = m[1] === "mr" ? "merge_requests" : "issues";
    await ctx.http.post(`${base(ctx)}/projects/${encodeURIComponent(proj)}/${kind}/${iid}/notes`, { body: a.text }, hdr(ctx, await ctx.token()));
    return { url: item.url };
  },
};
