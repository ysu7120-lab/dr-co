import { createServer, type IncomingMessage, type Server } from "node:http";

export interface LoggedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingMessage["headers"];
  body: string;
}
export type Handler = (r: LoggedRequest) => { status?: number; json?: unknown; text?: string; headers?: Record<string, string> } | undefined;

/** 시험용 가짜 외부 서버(127.0.0.1). 받은 요청을 모두 기록한다. */
export class MockServer {
  readonly log: LoggedRequest[] = [];
  private server: Server;
  origin = "";
  handler: Handler = () => undefined;
  constructor() {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const u = new URL(req.url ?? "/", "http://x");
        const r: LoggedRequest = { method: req.method ?? "GET", path: u.pathname, query: u.searchParams, headers: req.headers, body };
        this.log.push(r);
        const out = this.handler(r) ?? { status: 404, json: { message: "not found" } };
        res.statusCode = out.status ?? 200;
        for (const [k, v] of Object.entries(out.headers ?? {})) res.setHeader(k, v);
        if (out.text !== undefined) res.end(out.text);
        else { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(out.json ?? {})); }
      });
    });
  }
  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.origin = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
    return this;
  }
  close(): void {
    this.server.close();
    this.server.closeAllConnections?.();
  }
  get calls() {
    return this.log.map((r) => `${r.method} ${r.path}`);
  }
  reset(): void {
    this.log.length = 0;
  }
}
