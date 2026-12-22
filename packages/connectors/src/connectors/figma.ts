import type { ConnectorImpl, ConnectorCtx, ExternalItem } from "../types.js";
import { strip, trimUrl } from "./util.js";

const api = (ctx: ConnectorCtx) => trimUrl(ctx.cfg.baseUrl ?? "https://api.figma.com");
const hdr = (ctx: ConnectorCtx, t: string): Record<string, string> => (ctx.cfg.auth === "oauth" ? { authorization: `Bearer ${t}` } : { "x-figma-token": t });

interface FComment { id: string; message: string; created_at: string; resolved_at?: string | null; parent_id?: string | null; user?: { handle?: string; id?: string }; client_meta?: { node_id?: string } | null; order_id?: string | null }

export const figma: ConnectorImpl = {
  kind: "figma",
  label: "Figma",
  async health(ctx) {
    const r = await ctx.http.get(`${api(ctx)}/v1/me`, hdr(ctx, await ctx.token()));
    const d = r.data as { handle?: string; email?: string };
    return { who: d.handle ?? d.email ?? "Figma 계정" };
  },
  /** Figma 는 "이후 변경분" 조건이 없어 파일마다 댓글 목록을 받아 바뀐 것만 거울에 반영한다(요청 수는 파일 수와 같다) */
  async sync(ctx) {
    const h = hdr(ctx, await ctx.token());
    const items: ExternalItem[] = [];
    let requests = 0;
    for (const key of ctx.cfg.fileKeys ?? []) {
      const r = await ctx.http.get(`${api(ctx)}/v1/files/${encodeURIComponent(key)}/comments`, h);
      requests++;
      for (const c of (r.data as { comments?: FComment[] }).comments ?? []) {
        if (c.parent_id) continue; // 답글은 원 댓글 아래에 있으므로 최상위만
        const node = c.client_meta?.node_id;
        const mine = !!ctx.who && c.message.includes(`@${ctx.who}`);
        items.push({
          extId: `figma:${key}:${c.id}`, kind: "comment", key: null, title: `디자인 댓글 · ${c.user?.handle ?? "누군가"}`, text: strip(c.message), url: `https://www.figma.com/design/${key}${node ? `?node-id=${encodeURIComponent(node)}` : ""}#${c.id}`,
          status: c.resolved_at ? "resolved" : "unresolved", open: !c.resolved_at, assignee: null, due: null, updatedAt: c.resolved_at ?? c.created_at, project: key, labels: mine ? ["멘션"] : [], mine,
        });
      }
    }
    return { items, cursor: ctx.now.toISOString(), requests };
  },
};
