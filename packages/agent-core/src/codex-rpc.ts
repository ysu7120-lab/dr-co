import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

type Json = Record<string, unknown>;
export type NotificationHandler = (method: string, params: Json) => void;
export type RequestHandler = (method: string, params: Json) => Promise<unknown>;

/**
 * `codex app-server` 와 줄 단위 JSON-RPC 로 통신하는 최소 클라이언트.
 * 인증 정보는 다루지 않는다. 로그인은 codex 가 자기 홈 폴더에서 처리한다.
 */
export class CodexRpc {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private onNotification: NotificationHandler = () => {};
  private onRequest: RequestHandler = async () => ({});
  private exited = false;
  readonly stderrTail: string[] = [];

  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    createInterface({ input: child.stdout }).on("line", (line) => void this.handleLine(line));
    child.stderr.on("data", (d: Buffer) => {
      this.stderrTail.push(d.toString());
      if (this.stderrTail.length > 40) this.stderrTail.shift();
    });
    child.on("exit", (code) => {
      this.exited = true;
      for (const p of this.pending.values()) p.reject(new Error(`codex app-server 가 종료되었다(code=${String(code)})`));
      this.pending.clear();
    });
    child.on("error", (e) => {
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
    });
  }

  static start(exe: string, args: string[], env: NodeJS.ProcessEnv): CodexRpc {
    const child = spawn(exe, ["app-server", ...args], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env });
    return new CodexRpc(child);
  }

  setHandlers(h: { notification: NotificationHandler; request: RequestHandler }): void {
    this.onNotification = h.notification;
    this.onRequest = h.request;
  }

  request<T = any>(method: string, params?: Json): Promise<T> {
    if (this.exited) return Promise.reject(new Error("codex app-server 가 이미 종료되었다"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(JSON.stringify({ id, method, ...(params ? { params } : {}) }) + "\n");
    });
  }

  notify(method: string, params: Json = {}): void {
    if (!this.exited) this.child.stdin.write(JSON.stringify({ method, params }) + "\n");
  }

  close(): void {
    if (!this.exited) this.child.kill();
  }

  private async handleLine(line: string): Promise<void> {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.id !== undefined && m.method === undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(typeof m.error === "string" ? m.error : JSON.stringify(m.error)));
      else p.resolve(m.result);
    } else if (m.id !== undefined && m.method) {
      let result: unknown;
      try {
        result = await this.onRequest(m.method, m.params ?? {});
      } catch (e) {
        if (!this.exited) this.child.stdin.write(JSON.stringify({ id: m.id, error: { code: -32603, message: String(e) } }) + "\n");
        return;
      }
      if (!this.exited) this.child.stdin.write(JSON.stringify({ id: m.id, result }) + "\n");
    } else if (m.method) {
      this.onNotification(m.method, m.params ?? {});
    }
  }
}
