import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { redactSecrets, type GrantStore } from "@drco/workspace";
import { guardWrite, MAX_WRITE_BYTES, WRITE_DENY_MESSAGE, type WriteGuard } from "./guard.js";
import { diffLines, opHashOf, sha256, type OpKind, type Preview, type ResolvedOp } from "./ops.js";
import { ensureWriteSchema } from "./schema.js";

export type Origin = "chat" | "delegation";
export type RequestStatus = "pending" | "done" | "rejected" | "failed" | "denied";

export interface ProposeInput {
  /** write: 새 파일이면 만들기, 있으면 덮어쓰기 */
  kind: "write" | "edit" | "delete" | "move";
  path: string;
  root?: string;
  content?: string;
  find?: string;
  replace?: string;
  to?: string;
}

export interface ProposeContext {
  origin: Origin;
  convId?: string;
  delegationId?: number;
  batchId?: string;
  /** 이 폴더 안에서만 제안할 수 있다(상시 위임의 범위). 파일의 실제 경로로 판단한다. */
  scope?: { rootId: string; rel: string };
}

export type ProposeResult =
  | { ok: true; id: number; preview: Preview; deduped?: boolean }
  | { ok: false; reason: string; message: string; scope?: boolean };

export interface WriteRequest {
  id: number;
  createdAt: string;
  origin: Origin;
  convId: string | null;
  delegationId: number | null;
  batchId: string | null;
  op: ResolvedOp;
  preview: Preview;
  baseHash: string | null;
  opHash: string;
  status: RequestStatus;
  reason: string | null;
  decidedAt: string | null;
  journalId: number | null;
}

export interface JournalEntry {
  id: number;
  requestId: number;
  at: string;
  kind: OpKind;
  rootId: string;
  rel: string;
  moveToRel: string | null;
  undoneAt: string | null;
  undoError: string | null;
}

const PENDING_CAP = 200;
const norm = (p: string) => p.toLowerCase().replace(/\\$/, "");

/** 해시를 구하려고 통째로 읽는 파일 크기의 상한. 넘는 파일은 다루지 않는다(앱이 멈추거나 메모리를 다 쓰지 않게). */
export const MAX_TOUCH_BYTES = 64 * 1024 * 1024;

function readText(path: string): { ok: true; text: string; buf: Buffer } | { ok: false; why: string } {
  const st = statSync(path);
  if (st.size > MAX_WRITE_BYTES) return { ok: false, why: "너무 큰 파일이라 부분 수정하지 않는다" };
  const buf = readFileSync(path);
  if (buf.includes(0)) return { ok: false, why: "바이너리 파일은 부분 수정하지 않는다" };
  const text = buf.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(buf)) return { ok: false, why: "UTF-8 텍스트가 아니라 부분 수정하지 않는다" };
  return { ok: true, text, buf };
}

function atomicWrite(real: string, data: Buffer | string): void {
  const tmp = `${real}.drco-tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, data, { flag: "wx" });
    renameSync(tmp, real);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* 없다 */ }
    throw e;
  }
}

/** 쓰기 요청과 실행의 공통 바탕. 외부에는 `WriteQueue`(제안만)와 `WriteApprover`(승인·되돌리기)로 나뉘어 나간다. */
class Core {
  constructor(readonly db: DatabaseSync, readonly grants: GrantStore, readonly backupDir: string, readonly now: () => Date) {
    ensureWriteSchema(db);
    mkdirSync(backupDir, { recursive: true });
  }

  row(r: Record<string, unknown>): WriteRequest {
    return {
      id: Number(r.id), createdAt: String(r.created_at), origin: r.origin as Origin, convId: (r.conv_id as string | null) ?? null,
      delegationId: r.delegation_id === null ? null : Number(r.delegation_id), batchId: (r.batch_id as string | null) ?? null,
      op: JSON.parse(String(r.op)) as ResolvedOp, preview: JSON.parse(String(r.preview)) as Preview, baseHash: (r.base_hash as string | null) ?? null,
      opHash: String(r.op_hash), status: r.status as RequestStatus, reason: (r.reason as string | null) ?? null, decidedAt: (r.decided_at as string | null) ?? null,
      journalId: r.journal_id === null ? null : Number(r.journal_id),
    };
  }

  get(id: number): WriteRequest | null {
    const r = this.db.prepare("SELECT * FROM write_requests WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return r ? this.row(r) : null;
  }

  list(status?: RequestStatus, limit = 100): WriteRequest[] {
    const rows = (status
      ? this.db.prepare("SELECT * FROM write_requests WHERE status = ? ORDER BY id DESC LIMIT ?").all(status, limit)
      : this.db.prepare("SELECT * FROM write_requests ORDER BY id DESC LIMIT ?").all(limit)) as Record<string, unknown>[];
    return rows.map((r) => this.row(r));
  }

  journal(limit = 50): JournalEntry[] {
    return (this.db.prepare("SELECT * FROM write_journal ORDER BY id DESC LIMIT ?").all(limit) as Record<string, unknown>[]).map((r) => ({
      id: Number(r.id), requestId: Number(r.request_id), at: String(r.at), kind: r.kind as OpKind, rootId: String(r.root_id), rel: String(r.rel_path),
      moveToRel: (r.move_to_rel as string | null) ?? null, undoneAt: (r.undone_at as string | null) ?? null, undoError: (r.undo_error as string | null) ?? null,
    }));
  }

  insert(ctx: ProposeContext, op: ResolvedOp, preview: Preview, baseHash: string | null, status: RequestStatus, reason: string | null): number {
    const r = this.db
      .prepare(
        `INSERT INTO write_requests (created_at, origin, conv_id, delegation_id, batch_id, kind, root_id, rel_path, op, preview, base_hash, op_hash, status, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(this.now().toISOString(), ctx.origin, ctx.convId ?? null, ctx.delegationId ?? null, ctx.batchId ?? null, op.kind, op.rootId, op.rel, JSON.stringify(op), JSON.stringify(preview), baseHash, opHashOf(op, baseHash), status, reason);
    return Number(r.lastInsertRowid);
  }
}

const inScope = (real: string, scope: { real: string }): boolean => {
  const r = norm(real);
  const s = norm(scope.real);
  return r.startsWith(s + "\\");
};

/** 제안만 한다. 승인·실행·되돌리기는 없다. AI 도구와 자율 루프는 이것만 받는다. */
export class WriteQueue {
  constructor(private readonly c: Core) {}

  list(status?: RequestStatus, limit?: number): WriteRequest[] {
    return this.c.list(status, limit);
  }
  get(id: number): WriteRequest | null {
    return this.c.get(id);
  }

  propose(input: ProposeInput, ctx: ProposeContext): ProposeResult {
    const c = this.c;
    const denyRes = (reason: string, message: string, scope = false): ProposeResult => ({ ok: false, reason, message, ...(scope ? { scope } : {}) });
    const pending = (c.db.prepare("SELECT count(*) n FROM write_requests WHERE status = 'pending'").get() as { n: number }).n;
    if (pending >= PENDING_CAP) return denyRes("queue_full", "승인을 기다리는 요청이 너무 많다. 먼저 처리해야 한다");

    let scopeReal: { real: string } | null = null;
    if (ctx.scope) {
      const g = c.grants.list().find((x) => x.id === ctx.scope?.rootId);
      if (!g) return denyRes("scope", "위임 범위 폴더의 허락이 없다", true);
      scopeReal = { real: ctx.scope.rel ? `${g.path.replace(/\\$/, "")}\\${ctx.scope.rel.replace(/\//g, "\\")}` : g.path };
    }
    const g1: WriteGuard = guardWrite({ path: input.path, root: input.root }, c.grants);
    if (!g1.ok) return denyRes(g1.reason, WRITE_DENY_MESSAGE[g1.reason]);
    if (g1.exists && (g1.stat?.size ?? 0) > MAX_TOUCH_BYTES) return denyRes("too_large", "너무 큰 파일(64MB 초과)은 다루지 않는다");
    if (scopeReal && !inScope(g1.real, scopeReal)) return denyRes("out_of_scope", "위임받은 폴더 밖이라 제안할 수 없다", true);

    let op: ResolvedOp;
    let baseHash: string | null = null;
    let preview: Preview;
    const base = { rootId: g1.grant.id, rootName: g1.grant.name, rel: g1.rel, real: g1.real };

    if (input.kind === "write") {
      const content = input.content;
      if (typeof content !== "string") return denyRes("bad_input", "내용이 글이 아니다");
      if (content.includes("\0")) return denyRes("bad_input", "글 파일만 쓴다(NUL 문자)");
      if (Buffer.byteLength(content) > MAX_WRITE_BYTES) return denyRes("too_large", "내용이 너무 크다(1MB 이하)");
      if (g1.exists) {
        const before = readFileSync(g1.real);
        baseHash = sha256(before);
        op = { ...base, kind: "overwrite", content };
        const isText = !before.includes(0);
        preview = { title: `덮어쓰기: ${g1.grant.name}/${g1.rel}`, lines: isText ? diffLines(before.toString("utf8"), content) : ["(기존 파일은 바이너리) 통째로 바뀝니다"], bytesBefore: before.length, bytesAfter: Buffer.byteLength(content) };
      } else {
        op = { ...base, kind: "create", content };
        preview = { title: `새 파일: ${g1.grant.name}/${g1.rel}`, lines: content.split("\n").slice(0, 30).map((l) => `+ ${l.length > 160 ? l.slice(0, 160) + "…" : l}`), bytesBefore: null, bytesAfter: Buffer.byteLength(content) };
      }
    } else if (input.kind === "edit") {
      if (!g1.exists) return denyRes("not_found", "없는 파일은 고칠 수 없다");
      if (!input.find || typeof input.find !== "string" || typeof input.replace !== "string") return denyRes("bad_input", "바꿀 글(find)과 새 글(replace)이 필요하다");
      const cur = readText(g1.real);
      if (!cur.ok) return denyRes("not_text", cur.why);
      const n = cur.text.split(input.find).length - 1;
      if (n !== 1) return denyRes("not_unique", n === 0 ? "바꿀 글이 파일에 없다" : `바꿀 글이 ${n}군데 있다. 더 길게 적어 하나로 정한다`);
      const after = cur.text.replace(input.find, () => input.replace as string);
      if (Buffer.byteLength(after) > MAX_WRITE_BYTES) return denyRes("too_large", "결과가 너무 크다");
      baseHash = sha256(cur.buf);
      op = { ...base, kind: "edit", find: input.find, replace: input.replace };
      preview = { title: `수정: ${g1.grant.name}/${g1.rel}`, lines: diffLines(cur.text, after), bytesBefore: cur.buf.length, bytesAfter: Buffer.byteLength(after) };
    } else if (input.kind === "delete") {
      if (!g1.exists) return denyRes("not_found", "없는 파일이다");
      const before = readFileSync(g1.real);
      baseHash = sha256(before);
      op = { ...base, kind: "delete" };
      preview = { title: `삭제: ${g1.grant.name}/${g1.rel}`, lines: [`- ${before.length.toLocaleString("ko-KR")}바이트 파일. 삭제 전에 백업해 두어 되돌릴 수 있다`], bytesBefore: before.length, bytesAfter: null };
    } else {
      if (!g1.exists) return denyRes("not_found", "없는 파일이다");
      if (typeof input.to !== "string") return denyRes("bad_input", "옮길 위치(to)가 필요하다");
      const g2 = guardWrite({ path: input.to, root: input.root }, c.grants);
      if (!g2.ok) return denyRes(g2.reason === "exists" ? "exists" : g2.reason, `옮길 위치: ${WRITE_DENY_MESSAGE[g2.reason]}`);
      if (g2.exists) return denyRes("exists", "옮길 위치에 이미 파일이 있다");
      if (scopeReal && !inScope(g2.real, scopeReal)) return denyRes("out_of_scope", "옮길 위치가 위임받은 폴더 밖이다", true);
      if (g1.real.slice(0, 2).toLowerCase() !== g2.real.slice(0, 2).toLowerCase()) return denyRes("cross_drive", "다른 드라이브로는 옮기지 않는다");
      baseHash = sha256(readFileSync(g1.real));
      op = { ...base, kind: "move", toRel: g2.rel, toReal: g2.real };
      preview = { title: `이동: ${g1.grant.name}/${g1.rel} → ${g2.grant.name}/${g2.rel}`, lines: [`${g1.rel} → ${g2.rel}`], bytesBefore: g1.stat?.size ?? null, bytesAfter: g1.stat?.size ?? null };
      if (g2.grant.id !== g1.grant.id) op.toRel = `${g2.grant.name}/${g2.rel}`;
    }
    // 카드에는 비밀로 보이는 것을 가려서 보여 준다(실행하는 내용은 그대로)
    preview = { ...preview, lines: preview.lines.map((l) => redactSecrets(l).text) };

    const hash = opHashOf(op, baseHash);
    const dup = c.db.prepare("SELECT id FROM write_requests WHERE status = 'pending' AND op_hash = ?").get(hash) as { id: number } | undefined;
    if (dup) return { ok: true, id: dup.id, preview, deduped: true };
    return { ok: true, id: c.insert(ctx, op, preview, baseHash, "pending", null), preview };
  }

  /** 거부된 제안도 기록으로 남긴다(범위 밖 시도 같은 것을 나중에 보려고). 승인함에는 나오지 않는다. */
  recordDenied(input: ProposeInput, ctx: ProposeContext, reason: string): number {
    const op: ResolvedOp = { kind: input.kind === "write" ? "create" : (input.kind as OpKind), rootId: "", rootName: "", rel: input.path, real: "" };
    return this.c.insert(ctx, op, { title: `거부: ${input.path}`, lines: [reason], bytesBefore: null, bytesAfter: null }, null, "denied", reason);
  }
}

/** 승인·거절·되돌리기. 사용자 화면(IPC)만 이것을 받는다. */
export class WriteApprover {
  constructor(private readonly c: Core) {}

  /**
   * 카드에 보인 내용(opHash)이 그대로일 때만 실행한다. 파일이 그 사이에 바뀌었으면(base hash 불일치) 실행하지 않는다.
   */
  approve(id: number, opHash: string, by = "user"): { ok: boolean; message: string; journalId?: number } {
    const c = this.c;
    const req = c.get(id);
    if (!req) return { ok: false, message: "그런 요청이 없다" };
    if (req.status !== "pending") return { ok: false, message: `이미 처리된 요청이다(${req.status})` };
    if (req.opHash !== opHash) return { ok: false, message: "카드에 보인 내용과 다르다. 새로 확인해야 한다" };
    try {
      const jid = this.execute(req);
      c.db.prepare("UPDATE write_requests SET status = 'done', decided_at = ?, decided_by = ?, journal_id = ? WHERE id = ?").run(c.now().toISOString(), by, jid, id);
      return { ok: true, message: "실행했다", journalId: jid };
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      c.db.prepare("UPDATE write_requests SET status = 'failed', decided_at = ?, decided_by = ?, reason = ? WHERE id = ?").run(c.now().toISOString(), by, why.slice(0, 200), id);
      return { ok: false, message: why };
    }
  }

  /** 한 묶음(위임 실행 한 번)을 한 번에 승인한다. 각 요청은 따로 검사하고 따로 실패할 수 있다. */
  approveBatch(batchId: string, by = "user"): { done: number; failed: number } {
    let done = 0;
    let failed = 0;
    for (const r of this.c.list("pending", 500).filter((x) => x.batchId === batchId).reverse()) {
      if (this.approve(r.id, r.opHash, by).ok) done++;
      else failed++;
    }
    return { done, failed };
  }

  reject(id: number, by = "user"): boolean {
    const r = this.c.db.prepare("UPDATE write_requests SET status = 'rejected', decided_at = ?, decided_by = ? WHERE id = ? AND status = 'pending'").run(this.c.now().toISOString(), by, id);
    return Number(r.changes) === 1;
  }

  private execute(req: WriteRequest): number {
    const c = this.c;
    const op = req.op;
    // 실행 직전에 다시 검사한다(허락이 바뀌었을 수 있다)
    const g = guardWrite({ path: op.real, root: op.rootId }, c.grants);
    if (op.kind === "create") {
      if (!g.ok) throw new Error(WRITE_DENY_MESSAGE[g.reason]);
      if (g.exists) throw new Error("그 사이 같은 이름의 파일이 생겼다");
    } else {
      if (!g.ok) throw new Error(WRITE_DENY_MESSAGE[g.reason]);
      if (!g.exists) throw new Error("그 사이 파일이 없어졌다");
      if (sha256(readFileSync(g.real)) !== req.baseHash) throw new Error("그 사이 파일이 바뀌어서 실행하지 않았다(다시 요청해야 한다)");
    }
    let toReal = "";
    if (op.kind === "move") {
      const g2 = guardWrite({ path: op.toReal as string, root: op.rootId }, c.grants);
      if (!g2.ok) throw new Error(`옮길 위치: ${WRITE_DENY_MESSAGE[g2.reason]}`);
      if (g2.exists) throw new Error("옮길 위치에 그 사이 파일이 생겼다");
      toReal = g2.real;
    }
    const real = (g as Extract<WriteGuard, { ok: true }>).real;
    const beforeBuf = op.kind === "create" ? null : readFileSync(real);
    const beforeMtime = op.kind === "create" ? null : statSync(real).mtimeMs;
    const j = c.db
      .prepare("INSERT INTO write_journal (request_id, at, kind, root_id, rel_path, real_path, move_to_rel, move_to_real, before_hash, before_mtime_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(req.id, c.now().toISOString(), op.kind, op.rootId, op.rel, real, op.kind === "move" ? (op.toRel as string) : null, op.kind === "move" ? toReal : null, beforeBuf ? sha256(beforeBuf) : null, beforeMtime);
    const jid = Number(j.lastInsertRowid);
    const fail = (e: unknown): never => {
      c.db.prepare("DELETE FROM write_journal WHERE id = ?").run(jid);
      try { unlinkSync(join(c.backupDir, `${jid}.bak`)); } catch { /* 없다 */ }
      throw e;
    };
    try {
      let backup: string | null = null;
      if (beforeBuf && op.kind !== "move") {
        backup = `${jid}.bak`;
        const bp = join(c.backupDir, backup);
        copyFileSync(real, bp);
        if (sha256(readFileSync(bp)) !== sha256(beforeBuf)) throw new Error("백업을 확인하지 못해 실행하지 않았다");
      }
      let after: string | null = null;
      if (op.kind === "create" || op.kind === "overwrite") {
        atomicWrite(real, op.content as string);
        after = sha256(Buffer.from(op.content as string, "utf8"));
      } else if (op.kind === "edit") {
        const cur = readText(real);
        if (!cur.ok) throw new Error(cur.why);
        const text = cur.text.replace(op.find as string, () => op.replace as string);
        atomicWrite(real, text);
        after = sha256(Buffer.from(text, "utf8"));
      } else if (op.kind === "delete") {
        unlinkSync(real);
      } else {
        renameSync(real, toReal);
        after = beforeBuf ? sha256(beforeBuf) : null;
      }
      c.db.prepare("UPDATE write_journal SET after_hash = ?, backup = ? WHERE id = ?").run(after, backup, jid);
      return jid;
    } catch (e) {
      return fail(e);
    }
  }

  /** 실행한 변경을 원래대로 돌린다. 그 뒤 파일이 또 바뀌었으면 하지 않는다. 바이트 단위로 원본과 같아진다. */
  undo(journalId: number): { ok: boolean; message: string } {
    const c = this.c;
    const j = c.db.prepare("SELECT * FROM write_journal WHERE id = ?").get(journalId) as Record<string, unknown> | undefined;
    if (!j) return { ok: false, message: "그런 기록이 없다" };
    if (j.undone_at) return { ok: false, message: "이미 되돌렸다" };
    const kind = j.kind as OpKind;
    const real = String(j.real_path);
    const fail = (m: string) => {
      c.db.prepare("UPDATE write_journal SET undo_error = ? WHERE id = ?").run(m, journalId);
      return { ok: false, message: m };
    };
    try {
      const rootId = String(j.root_id);
      const bak = j.backup ? join(c.backupDir, String(j.backup)) : null;
      const restore = (): void => {
        if (!bak || !existsSync(bak)) throw new Error("백업이 없다");
        const data = readFileSync(bak);
        if (sha256(data) !== j.before_hash) throw new Error("백업이 손상됐다");
        atomicWrite(real, data);
        if (j.before_mtime_ms !== null) utimesSync(real, new Date(), new Date(Number(j.before_mtime_ms)));
      };
      if (kind === "move") {
        const to = String(j.move_to_real);
        const g2 = guardWrite({ path: to, root: rootId }, c.grants);
        if (!g2.ok || !g2.exists) return fail("옮겨 둔 파일이 그 자리에 없다");
        const g1 = guardWrite({ path: real, root: rootId }, c.grants, { restore: true });
        if (!g1.ok) return fail(g1.reason === "exists" ? "원래 자리에 그 사이 다른 파일이 생겼다" : WRITE_DENY_MESSAGE[g1.reason]);
        if (g1.exists) return fail("원래 자리에 그 사이 다른 파일이 생겼다"); // 덮어쓰지 않는다
        if (sha256(readFileSync(to)) !== j.after_hash) return fail("옮긴 뒤 파일이 또 바뀌어 되돌리지 않는다");
        renameSync(to, real);
      } else {
        // 되돌리기는 원래 있던 파일을 제자리에 돌려놓는 일이라 "새로 만들 수 없는 종류" 검사는 하지 않는다
        const g = guardWrite({ path: real, root: rootId }, c.grants, { restore: true });
        if (kind === "delete") {
          if (!g.ok) return fail(g.reason === "exists" ? "그 자리에 그 사이 다른 파일이 생겼다" : WRITE_DENY_MESSAGE[g.reason]);
          if (g.exists) return fail("그 자리에 그 사이 다른 파일이 생겼다");
          restore();
        } else {
          if (!g.ok) return fail(WRITE_DENY_MESSAGE[g.reason]);
          if (!g.exists) return fail("파일이 그 사이 없어졌다");
          if (sha256(readFileSync(g.real)) !== j.after_hash) return fail("그 뒤 파일이 또 바뀌어 되돌리지 않는다");
          if (kind === "create") unlinkSync(real);
          else restore();
        }
      }
      c.db.prepare("UPDATE write_journal SET undone_at = ?, undo_error = NULL WHERE id = ?").run(c.now().toISOString(), journalId);
      return { ok: true, message: "되돌렸다" };
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  }

  journal(limit?: number): JournalEntry[] {
    return this.c.journal(limit);
  }
}

export interface WriteSystem {
  /** AI 도구와 자율 루프에 주는 것: 제안만 */
  queue: WriteQueue;
  /** 사용자 화면(IPC)에만 주는 것: 승인·거절·되돌리기 */
  approver: WriteApprover;
}

export function createWriteSystem(o: { db: DatabaseSync; grants: GrantStore; backupDir: string; now?: () => Date }): WriteSystem {
  const core = new Core(o.db, o.grants, o.backupDir, o.now ?? (() => new Date()));
  return { queue: new WriteQueue(core), approver: new WriteApprover(core) };
}
