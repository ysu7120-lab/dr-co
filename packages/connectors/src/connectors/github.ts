import type { ConnectorImpl, ConnectorCtx, ExternalItem } from "../types.js";
import { daysAgoIso, maxIso, strip, trimUrl } from "./util.js";

const api = (ctx: ConnectorCtx) => trimUrl(ctx.cfg.baseUrl ?? "https://api.github.com");
const hdr = (t: string) => ({ authorization: `Bearer ${t}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" });

interface GhIssue {
  number: number; title: string; body?: string | null; state: string; html_url: string; updated_at: string; assignee?: { login: string } | null; assignees?: { login: string }[];
  labels?: ({ name: string } | string)[]; pull_request?: unknown; repository?: { full_name: string }; repository_url?: string; draft?: boolean; user?: { login: string }; requested_reviewers?: { login: string }[];
}

function toItem(i: GhIssue, who: string | null, review: boolean): ExternalItem {
  const repo = i.repository?.full_name ?? (i.repository_url ?? "").split("/repos/")[1] ?? "?";
  const assignees = [i.assignee?.login, ...(i.assignees ?? []).map((a) => a.login)].filter((x): x is string => !!x);
  const pr = !!i.pull_request;
  return {
    extId: `github:${repo}#${i.number}`, kind: pr ? "pr" : "issue", key: `${repo}#${i.number}`, title: i.title, text: strip(i.body), url: i.html_url,
    status: i.state === "open" ? (pr && i.draft ? "draft" : "open") : "closed", open: i.state === "open", assignee: assignees[0] ?? null, due: null, updatedAt: i.updated_at, project: repo,
    labels: (i.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)), mine: review || (!!who && (assignees.includes(who) || i.user?.login === who)),
  };
}

export const github: ConnectorImpl = {
  kind: "github",
  label: "GitHub",
  async health(ctx) {
    const r = await ctx.http.get(`${api(ctx)}/user`, hdr(await ctx.token()));
    return { who: (r.data as { login: string }).login };
  },
  async sync(ctx, cursor) {
    const h = hdr(await ctx.token());
    const since = cursor ?? daysAgoIso(ctx.now, ctx.cfg.initialDays ?? 30);
    const byId = new Map<string, ExternalItem>();
    let newest = cursor;
    let requests = 0;
    for (let page = 1; page <= 20; page++) {
      const r = await ctx.http.get(`${api(ctx)}/issues?filter=all&state=all&since=${encodeURIComponent(since)}&sort=updated&direction=asc&per_page=50&page=${page}`, h);
      requests++;
      const list = r.data as GhIssue[];
      for (const i of list) {
        const it = toItem(i, ctx.who, false);
        byId.set(it.extId, it);
        newest = maxIso(newest, i.updated_at);
      }
      if (list.length < 50) break;
    }
    // 내게 온 리뷰 요청(열린 PR)
    const rr = await ctx.http.get(`${api(ctx)}/search/issues?q=${encodeURIComponent("is:pr is:open review-requested:@me")}&per_page=50`, h);
    requests++;
    // 리뷰 요청은 "이후 변경분" 목록이 아니므로 동기화 위치를 옮기는 데 쓰지 않는다(이슈 목록을 다 받지 못했을 때 건너뛰지 않게)
    for (const i of (rr.data as { items?: GhIssue[] }).items ?? []) {
      const it = toItem(i, ctx.who, true);
      byId.set(it.extId, { ...it, labels: [...it.labels, "리뷰 요청"] });
    }
    return { items: [...byId.values()], cursor: newest ?? ctx.now.toISOString(), requests };
  },
  async act(ctx, a, item) {
    if (!item?.key) throw new Error("대상 항목을 찾지 못했다");
    const [repo, n] = item.key.split("#");
    await ctx.http.post(`${api(ctx)}/repos/${repo}/issues/${n}/comments`, { body: a.text }, hdr(await ctx.token()));
    return { url: item.url };
  },
};
