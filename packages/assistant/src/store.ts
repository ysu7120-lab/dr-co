import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface Source {
  /** 사용자에게 보이는 경로: 폴더이름/상대경로 */
  label: string;
  grantId: string;
  rel: string;
}

export type AnswerKind = "answer" | "unknown" | "chat" | "ungrounded" | "error";

export interface StoredMessage {
  id: number;
  convId: string;
  role: "user" | "assistant";
  text: string;
  kind: AnswerKind | null;
  sources: Source[];
  at: string;
  /** 모델·토큰 등 */
  meta: Record<string, unknown>;
}

export interface Conversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  sessionId: string | null;
}

/** 대화 저장소. 앱을 닫았다 열어도 대화가 남는다. */
export class ChatStore {
  readonly db: DatabaseSync;
  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, session_id TEXT
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY, conv_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role TEXT NOT NULL, text TEXT NOT NULL, kind TEXT, sources TEXT NOT NULL DEFAULT '[]', at TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS messages_conv ON messages (conv_id, id);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  createConversation(title = "새 대화"): Conversation {
    const id = `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
    const now = new Date().toISOString();
    this.db.prepare("INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, title, now, now);
    return { id, title, createdAt: now, updatedAt: now, sessionId: null };
  }

  getConversation(id: string): Conversation | null {
    const r = this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as Record<string, string | null> | undefined;
    return r ? this.conv(r) : null;
  }

  listConversations(): Conversation[] {
    return (this.db.prepare("SELECT * FROM conversations ORDER BY updated_at DESC, id DESC").all() as Record<string, string | null>[]).map((r) => this.conv(r));
  }

  setTitle(id: string, title: string): void {
    this.db.prepare("UPDATE conversations SET title = ? WHERE id = ?").run(title.slice(0, 80), id);
  }

  setSession(id: string, sessionId: string | null): void {
    this.db.prepare("UPDATE conversations SET session_id = ? WHERE id = ?").run(sessionId, id);
  }

  deleteConversation(id: string): void {
    this.db.prepare("DELETE FROM messages WHERE conv_id = ?").run(id);
    this.db.prepare("DELETE FROM conversations WHERE id = ?").run(id);
  }

  addMessage(m: { convId: string; role: "user" | "assistant"; text: string; kind?: AnswerKind | null; sources?: Source[]; meta?: Record<string, unknown> }): StoredMessage {
    const at = new Date().toISOString();
    const id = Number(
      this.db
        .prepare("INSERT INTO messages (conv_id, role, text, kind, sources, at, meta) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(m.convId, m.role, m.text, m.kind ?? null, JSON.stringify(m.sources ?? []), at, JSON.stringify(m.meta ?? {})).lastInsertRowid,
    );
    this.db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(at, m.convId);
    return { id, convId: m.convId, role: m.role, text: m.text, kind: m.kind ?? null, sources: m.sources ?? [], at, meta: m.meta ?? {} };
  }

  /** 끝난 뒤 내용이 정해지는 메시지(회의 등)의 글을 바꾼다 */
  setMessageText(id: number, text: string): void {
    this.db.prepare("UPDATE messages SET text = ? WHERE id = ?").run(text, id);
  }

  messages(convId: string): StoredMessage[] {
    return (this.db.prepare("SELECT * FROM messages WHERE conv_id = ? ORDER BY id").all(convId) as Record<string, unknown>[]).map((r) => ({
      id: Number(r.id), convId: String(r.conv_id), role: r.role as "user" | "assistant", text: String(r.text), kind: (r.kind as AnswerKind | null) ?? null,
      sources: JSON.parse(String(r.sources)) as Source[], at: String(r.at), meta: JSON.parse(String(r.meta)) as Record<string, unknown>,
    }));
  }

  getSetting(key: string): string | null {
    return (this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value ?? null;
  }
  setSetting(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
  }

  close(): void {
    this.db.close();
  }

  private conv(r: Record<string, string | null>): Conversation {
    return { id: String(r.id), title: String(r.title), createdAt: String(r.created_at), updatedAt: String(r.updated_at), sessionId: r.session_id ?? null };
  }
}
