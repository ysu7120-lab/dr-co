import type { ConnectorHub } from "./hub.js";
import { redactSecrets } from "@drco/workspace";
import { sha } from "./store.js";
import type { ExtAction } from "./types.js";

export interface ExtRequest {
  id: number;
  createdAt: string;
  origin: "chat";
  convId: string | null;
  connId: string;
  connName: string;
  action: ExtAction;
  preview: string;
  opHash: string;
  /** sending: 승인되어 보내는 중(이 상태에서는 다시 승인·거절할 수 없다) */
  status: "pending" | "sending" | "done" | "failed" | "rejected";
  reason: string | null;
  resultUrl: string | null;
}

const CAP = 100;

/** 외부로 나가는 쓰기 제안. 제안만 할 수 있다(승인·실행은 `ExtApprover`). */
export class ExtQueue {
  constructor(protected readonly hub: ConnectorHub, protected readonly now: () => Date = () => new Date()) {}

  protected get db() {
    return this.hub.store.db;
  }
  protected row(r: Record<string, unknown>): ExtRequest {
    const c = this.hub.store.get(String(r.conn_id));
    return { id: Number(r.id), createdAt: String(r.created_at), origin: "chat", convId: (r.conv_id as string | null) ?? null, connId: String(r.conn_id), connName: c?.name ?? "(삭제된 연결)", action: { kind: r.kind as ExtAction["kind"], target: String(r.target), text: String(r.text) }, preview: String(r.preview), opHash: String(r.op_hash), status: r.status as ExtRequest["status"], reason: (r.reason as string | null) ?? null, resultUrl: (r.result_url as string | null) ?? null };
  }
  list(status?: ExtRequest["status"], limit = 100): ExtRequest[] {
    const rows = (status ? this.db.prepare("SELECT * FROM ext_actions WHERE status = ? ORDER BY id DESC LIMIT ?").all(status, limit) : this.db.prepare("SELECT * FROM ext_actions ORDER BY id DESC LIMIT ?").all(limit)) as Record<string, unknown>[];
    return rows.map((r) => this.row(r));
  }
  get(id: number): ExtRequest | null {
    const r = this.db.prepare("SELECT * FROM ext_actions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? this.row(r) : null;
  }

  /** 거울에 있는 항목(댓글)이나 거울에서 본 스페이스(채팅)에만 쓸 수 있다. AI 가 주소나 대상을 지어낼 수 없다. */
  propose(o: { connId: string; kind: ExtAction["kind"]; target: string; text: string }, ctx: { origin: "chat"; convId?: string }): { ok: true; id: number; preview: string } | { ok: false; message: string } {
    const c = this.hub.store.get(o.connId);
    if (!c) return { ok: false, message: "그런 연결이 없다" };
    if (c.status === "needs_reauth") return { ok: false, message: "이 연결은 다시 연결해야 한다" };
    const text = o.text.trim();
    if (!text || text.length > 4000 || text.includes("\0")) return { ok: false, message: "내용이 비었거나 너무 길다(4000자 이하)" };
    let where: string;
    if (o.kind === "comment") {
      if (c.kind === "figma" || c.kind === "gchat") return { ok: false, message: "이 도구에는 항목 댓글을 쓰지 않는다" };
      const it = this.hub.store.item(o.connId, o.target);
      if (!it) return { ok: false, message: "거울에 없는 항목이다(ext_search 로 찾은 id 만 쓴다)" };
      where = `${c.name} ${it.key ?? it.title} 에 댓글`;
    } else {
      if (c.kind !== "gchat") return { ok: false, message: "채팅 메시지는 Google Chat 연결에만 보낸다" };
      const sp = this.hub.store.items({ connId: o.connId, limit: 5000 }).find((i) => i.project === o.target);
      if (!sp) return { ok: false, message: "거울에서 본 적 없는 스페이스다" };
      where = `${c.name} ${sp.title.split(" · ")[1] ?? o.target} 스페이스에 메시지`;
    }
    const pending = (this.db.prepare("SELECT count(*) n FROM ext_actions WHERE status = 'pending'").get() as { n: number }).n;
    if (pending >= CAP) return { ok: false, message: "승인을 기다리는 요청이 너무 많다" };
    const preview = redactSecrets(`${where}:\n${text}`).text;
    const hash = sha(JSON.stringify([o.connId, o.kind, o.target, text]));
    const dup = this.db.prepare("SELECT id FROM ext_actions WHERE status = 'pending' AND op_hash = ?").get(hash) as { id: number } | undefined;
    if (dup) return { ok: true, id: dup.id, preview };
    const r = this.db.prepare("INSERT INTO ext_actions (created_at, origin, conv_id, conn_id, kind, target, text, preview, op_hash, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')").run(this.now().toISOString(), ctx.origin, ctx.convId ?? null, o.connId, o.kind, o.target, text, preview, hash);
    return { ok: true, id: Number(r.lastInsertRowid), preview };
  }
}

/** 외부 쓰기의 승인·거절. 사용자 화면(IPC)만 받는다. 보낸 것은 되돌릴 수 없다. */
export class ExtApprover extends ExtQueue {
  async approve(id: number, opHash: string): Promise<{ ok: boolean; message: string; url?: string | null }> {
    const r = this.get(id);
    if (!r) return { ok: false, message: "그런 요청이 없다" };
    if (r.status !== "pending") return { ok: false, message: `이미 처리된 요청이다(${r.status})` };
    if (r.opHash !== opHash) return { ok: false, message: "카드에 보인 내용과 다르다. 새로 확인해야 한다" };
    // 보내기 전에 먼저 이 요청을 잡는다. 단추를 두 번 누르거나 보내는 중에 거절해도 한 번만 나간다.
    const claimed = Number(this.db.prepare("UPDATE ext_actions SET status = 'sending', decided_at = ? WHERE id = ? AND status = 'pending'").run(this.now().toISOString(), id).changes) === 1;
    if (!claimed) return { ok: false, message: "이미 처리 중인 요청이다" };
    try {
      const res = await this.hub.execute(r.connId, r.action);
      this.db.prepare("UPDATE ext_actions SET status = 'done', decided_at = ?, result_url = ? WHERE id = ?").run(this.now().toISOString(), res.url, id);
      return { ok: true, message: "보냈다", url: res.url };
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      this.db.prepare("UPDATE ext_actions SET status = 'failed', decided_at = ?, reason = ? WHERE id = ?").run(this.now().toISOString(), why.slice(0, 200), id);
      return { ok: false, message: why };
    }
  }
  reject(id: number): boolean {
    return Number(this.db.prepare("UPDATE ext_actions SET status = 'rejected', decided_at = ? WHERE id = ? AND status = 'pending'").run(this.now().toISOString(), id).changes) === 1;
  }
}

export function createExtSystem(hub: ConnectorHub, now?: () => Date): { queue: ExtQueue; approver: ExtApprover } {
  // 보내는 중에 앱이 꺼졌던 요청은 나갔는지 알 수 없다. 다시 보내지 않고 실패로 남긴다(사용자가 확인하고 다시 요청한다).
  hub.store.db.prepare("UPDATE ext_actions SET status = 'failed', reason = '보내는 중에 앱이 종료되어 전송 여부를 확인하지 못했다' WHERE status = 'sending'").run();
  return { queue: new ExtQueue(hub, now), approver: new ExtApprover(hub, now) };
}
