import type { ConnectorImpl, ConnectorCtx, ExternalItem } from "../types.js";
import { capCursor, daysAgoIso, maxIso, strip, trimUrl } from "./util.js";

const API = "https://chat.googleapis.com/v1";
const apiBase = (ctx: ConnectorCtx) => (ctx.cfg.baseUrl ? `${trimUrl(ctx.cfg.baseUrl)}/v1` : API);
const hdr = (t: string) => ({ authorization: `Bearer ${t}` });

interface Space { name: string; displayName?: string; spaceType?: string }
interface Msg {
  name: string; text?: string; createTime: string; lastUpdateTime?: string; sender?: { displayName?: string; name?: string; type?: string }; thread?: { name?: string };
  annotations?: { type?: string; userMention?: { user?: { name?: string; displayName?: string }; type?: string } }[];
  space?: { name?: string };
}

export const gchat: ConnectorImpl = {
  kind: "gchat",
  label: "Google Chat",
  async health(ctx) {
    await ctx.http.get(`${apiBase(ctx)}/spaces?pageSize=1`, hdr(await ctx.token()));
    return { who: ctx.cfg.displayName ?? ctx.cfg.email ?? "Google 계정" };
  },
  async sync(ctx, cursor) {
    const h = hdr(await ctx.token());
    const since = cursor ?? daysAgoIso(ctx.now, ctx.cfg.initialDays ?? 14);
    let requests = 0;
    const spaces: Space[] = [];
    let tok: string | null = null;
    for (let i = 0; i < 10; i++) {
      const r = await ctx.http.get(`${apiBase(ctx)}/spaces?pageSize=100${tok ? `&pageToken=${encodeURIComponent(tok)}` : ""}`, h);
      requests++;
      const d = r.data as { spaces?: Space[]; nextPageToken?: string };
      spaces.push(...(d.spaces ?? []));
      tok = d.nextPageToken ?? null;
      if (!tok) break;
    }
    const wanted = ctx.cfg.spaces?.length ? spaces.filter((s) => ctx.cfg.spaces?.includes(s.name)) : spaces;
    const items: ExternalItem[] = [];
    let newest = cursor;
    let truncatedAt: string | null = null;
    for (const s of wanted) {
      let pt: string | null = null;
      let lastInSpace: string | null = null;
      for (let i = 0; i < 10; i++) {
        const filter = encodeURIComponent(`createTime > "${since}"`);
        const r = await ctx.http.get(`${apiBase(ctx)}/${s.name}/messages?pageSize=100&orderBy=${encodeURIComponent("createTime asc")}&filter=${filter}${pt ? `&pageToken=${encodeURIComponent(pt)}` : ""}`, h);
        requests++;
        const d = r.data as { messages?: Msg[]; nextPageToken?: string };
        for (const m of d.messages ?? []) {
          const mention = (m.annotations ?? []).some((a) => a.type === "USER_MENTION" && (a.userMention?.user?.displayName === ctx.who || a.userMention?.user?.name === ctx.who || a.userMention?.type === "ALL"));
          const dm = s.spaceType === "DIRECT_MESSAGE" || s.spaceType === "DM";
          const spaceId = s.name.replace(/^spaces\//, "");
          items.push({
            extId: m.name, kind: "message", key: null, title: `${m.sender?.displayName ?? "누군가"} · ${s.displayName ?? s.name}`, text: strip(m.text), url: `https://chat.google.com/room/${spaceId}`,
            status: "message", open: true, assignee: null, due: null, updatedAt: m.lastUpdateTime ?? m.createTime, project: s.name, labels: [...(mention ? ["멘션"] : []), ...(dm ? ["다이렉트"] : [])],
            mine: mention || (dm && m.sender?.type !== "BOT" && (m.sender?.displayName ?? "") !== ctx.who),
          });
          newest = maxIso(newest, m.createTime);
          lastInSpace = m.createTime;
        }
        pt = d.nextPageToken ?? null;
        if (!pt) break;
      }
      // 이 스페이스를 다 받지 못했으면(쪽 수 상한) 여기서 마지막으로 받은 시각까지만 위치를 옮긴다
      if (pt && lastInSpace && (truncatedAt === null || lastInSpace < truncatedAt)) truncatedAt = lastInSpace;
    }
    return { items, cursor: capCursor(newest, truncatedAt) ?? ctx.now.toISOString(), requests };
  },
  async act(ctx, a) {
    if (!/^spaces\/[A-Za-z0-9_-]+$/.test(a.target)) throw new Error("스페이스 이름 형식이 아니다");
    await ctx.http.post(`${apiBase(ctx)}/${a.target}/messages`, { text: a.text }, hdr(await ctx.token()));
    return { url: `https://chat.google.com/room/${a.target.replace(/^spaces\//, "")}` };
  },
};
