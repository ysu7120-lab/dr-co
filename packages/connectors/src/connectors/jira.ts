import { AuthError, type ConnectorImpl, type ConnectorCtx, type ExternalItem } from "../types.js";
import { adfText, basic, daysAgoIso, maxIso, strip, trimUrl } from "./util.js";

const FIELDS = "summary,status,assignee,reporter,duedate,labels,updated,project,description,issuetype";

function headers(ctx: ConnectorCtx, token: string): Record<string, string> {
  if (ctx.cfg.flavor === "datacenter") return { authorization: `Bearer ${token}` };
  if (!ctx.cfg.email) throw new AuthError("Jira Cloud 는 이메일이 필요하다");
  return { authorization: basic(ctx.cfg.email, token) };
}
const base = (ctx: ConnectorCtx) => {
  if (!ctx.cfg.baseUrl) throw new Error("Jira 사이트 주소가 없다");
  return trimUrl(ctx.cfg.baseUrl);
};
const api = (ctx: ConnectorCtx) => (ctx.cfg.flavor === "datacenter" ? "/rest/api/2" : "/rest/api/3");

interface JiraIssue {
  key: string;
  fields: {
    summary?: string; status?: { name?: string; statusCategory?: { key?: string } }; assignee?: { displayName?: string; emailAddress?: string; accountId?: string; name?: string } | null;
    reporter?: { displayName?: string } | null; duedate?: string | null; labels?: string[]; updated?: string; project?: { key?: string; name?: string }; description?: unknown;
  };
}

/**
 * JQL 의 날짜 글자는 분 단위이고 Jira 사용자 설정의 시간대로 해석된다(우리는 그 시간대를 모른다).
 * UTC 로 적되 13시간 앞에서부터 요청해, 어느 시간대여도 빠뜨리지 않는다. 겹쳐 온 항목은 내용 해시로 걸러진다.
 */
const jqlTime = (iso: string) => {
  const d = new Date(Date.parse(iso) - 13 * 3_600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};

export const jira: ConnectorImpl = {
  kind: "jira",
  label: "Jira",
  async health(ctx) {
    const r = await ctx.http.get(`${base(ctx)}${api(ctx)}/myself`, headers(ctx, await ctx.token()));
    const d = r.data as { displayName?: string; emailAddress?: string; name?: string };
    return { who: d.displayName ?? d.emailAddress ?? d.name ?? "(이름 없음)" };
  },
  async sync(ctx, cursor) {
    const h = headers(ctx, await ctx.token());
    const since = cursor ?? daysAgoIso(ctx.now, ctx.cfg.initialDays ?? 30);
    const jql = `(assignee = currentUser() OR reporter = currentUser() OR watcher = currentUser()) AND updated >= "${jqlTime(since)}" ORDER BY updated ASC`;
    const items: ExternalItem[] = [];
    let newest = cursor;
    let requests = 0;
    const dc = ctx.cfg.flavor === "datacenter";
    let next: string | null = null;
    let start = 0;
    for (let page = 0; page < 20; page++) {
      const url = dc
        ? `${base(ctx)}/rest/api/2/search?jql=${encodeURIComponent(jql)}&fields=${FIELDS}&maxResults=50&startAt=${start}`
        : `${base(ctx)}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&fields=${FIELDS}&maxResults=50${next ? `&nextPageToken=${encodeURIComponent(next)}` : ""}`;
      const r = await ctx.http.get(url, h);
      requests++;
      const d = r.data as { issues?: JiraIssue[]; nextPageToken?: string; total?: number; startAt?: number; maxResults?: number; isLast?: boolean };
      for (const i of d.issues ?? []) {
        const f = i.fields;
        const cat = f.status?.statusCategory?.key;
        const mine = !!f.assignee && (f.assignee.displayName === ctx.who || f.assignee.emailAddress === ctx.who || f.assignee.name === ctx.who);
        const updated = f.updated ?? ctx.now.toISOString();
        newest = maxIso(newest, new Date(updated).toISOString());
        items.push({
          extId: `jira:${i.key}`, kind: "issue", key: i.key, title: f.summary ?? i.key, text: strip(typeof f.description === "string" ? f.description : adfText(f.description)),
          url: `${base(ctx)}/browse/${i.key}`, status: f.status?.name ?? "?", open: cat !== "done", assignee: f.assignee?.displayName ?? null, due: f.duedate ?? null,
          updatedAt: new Date(updated).toISOString(), project: f.project?.key ?? null, labels: f.labels ?? [], mine,
        });
      }
      if (dc) {
        start += (d.issues ?? []).length;
        if (!d.issues?.length || start >= (d.total ?? 0)) break;
      } else {
        next = d.nextPageToken ?? null;
        if (!next || d.isLast) break;
      }
    }
    // 갱신 시각 오름차순으로 받으므로, 쪽 수 상한에 걸려도 본 것까지만 위치가 옮겨져 다음에 이어 받는다
    return { items, cursor: newest ?? ctx.now.toISOString(), requests };
  },
  async act(ctx, a) {
    const key = a.target.replace(/^jira:/, "");
    const dc = ctx.cfg.flavor === "datacenter";
    const body = dc ? { body: a.text } : { body: { version: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: a.text }] }] } };
    await ctx.http.post(`${base(ctx)}${api(ctx)}/issue/${encodeURIComponent(key)}/comment`, body, headers(ctx, await ctx.token()));
    return { url: `${base(ctx)}/browse/${key}` };
  },
};
