import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname } from "node:path";
import { z } from "zod";

export const PageContextSchema = z.object({
  type: z.literal("context"),
  url: z.string().max(2048).regex(/^https?:\/\//i),
  title: z.string().max(500).default(""),
  selection: z.string().max(20_000).default(""),
  body: z.string().max(20_000).default(""),
});
export type PageContext = z.infer<typeof PageContextSchema>;

export interface BridgeOptions {
  /** 호스트가 읽는 접속 정보 파일(포트·토큰). 앱을 켤 때마다 새로 쓴다 */
  bridgeFile: string;
  /** 허용하는 확장 출처(chrome-extension://<id>/) */
  allowedCallers: string[];
  /** 사용자가 확장을 눌러 컨텍스트가 도착했을 때 */
  onContext: (c: PageContext, caller: string) => void;
  maxBytes?: number;
  /** 초당 허용 요청 수 */
  ratePerSec?: number;
}

export interface BridgeStats {
  accepted: number;
  rejected: Record<string, number>;
}

/**
 * 확장 → 네이티브 호스트 → 이 서버로 오는 "사용자가 부른" 화면 컨텍스트를 받는다. 127.0.0.1 에서만 듣고, 받기 전에 순서대로 거른다:
 *  1) Host 헤더가 우리 주소가 아니면 거부(DNS 리바인딩) 2) Origin 헤더가 있으면 거부(웹 페이지가 보낸 요청은 브라우저가 항상 Origin 을 붙인다)
 *  3) 인증 토큰이 없거나 다르면 거부 4) 호출한 확장 출처가 허용 목록에 없으면 거부 5) 크기·모양·속도 검사
 * 토큰은 앱을 켤 때마다 새로 만든다. CORS 허용 헤더는 어떤 경우에도 붙이지 않는다.
 */
export class BridgeServer {
  private server: Server | null = null;
  private token = "";
  port = 0;
  readonly stats: BridgeStats = { accepted: 0, rejected: {} };
  private window: number[] = [];

  constructor(private readonly o: BridgeOptions) {}

  private reject(res: import("node:http").ServerResponse, status: number, why: string): void {
    this.stats.rejected[why] = (this.stats.rejected[why] ?? 0) + 1;
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: false }));
  }

  async start(): Promise<void> {
    this.token = randomBytes(32).toString("hex");
    this.server = createServer((req, res) => {
      const host = req.headers.host ?? "";
      if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return this.reject(res, 421, "host");
      if (req.headers.origin !== undefined) return this.reject(res, 403, "origin");
      const auth = req.headers.authorization ?? "";
      const given = Buffer.from(auth.startsWith("Bearer ") ? auth.slice(7) : "");
      const want = Buffer.from(this.token);
      if (given.length !== want.length || !timingSafeEqual(given, want)) return this.reject(res, 401, "auth");
      const caller = String(req.headers["x-drco-caller"] ?? "");
      if (!this.o.allowedCallers.includes(caller)) return this.reject(res, 403, "caller");
      if (req.method !== "POST" || req.url !== "/v1/context") return this.reject(res, 404, "route");
      if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return this.reject(res, 415, "type");
      const now = Date.now();
      this.window = this.window.filter((t) => now - t < 1000);
      if (this.window.length >= (this.o.ratePerSec ?? 5)) return this.reject(res, 429, "rate");
      this.window.push(now);
      const max = this.o.maxBytes ?? 200_000;
      const len = Number(req.headers["content-length"] ?? 0);
      if (len > max) return this.reject(res, 413, "size");
      let size = 0;
      const chunks: Buffer[] = [];
      let over = false;
      req.on("data", (d: Buffer) => {
        size += d.length;
        if (size > max) { over = true; req.destroy(); return; }
        chunks.push(d);
      });
      req.on("close", () => { if (over && !res.writableEnded) this.reject(res, 413, "size"); });
      req.on("end", () => {
        if (over) return;
        let parsed: z.ZodSafeParseResult<PageContext>;
        try {
          parsed = PageContextSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          return this.reject(res, 400, "json");
        }
        if (!parsed.success) return this.reject(res, 400, "schema");
        this.stats.accepted++;
        try { this.o.onContext(parsed.data, caller); } catch { /* 화면 쪽 오류가 요청을 실패시키지 않는다 */ }
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => this.server?.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as { port: number }).port;
    mkdirSync(dirname(this.o.bridgeFile), { recursive: true });
    writeFileSync(this.o.bridgeFile, JSON.stringify({ port: this.port, token: this.token, pid: process.pid, startedAt: new Date().toISOString() }));
  }

  /** 시험용: 지금 토큰(실제 앱 코드는 이 값을 파일 말고는 내보내지 않는다) */
  get currentToken(): string {
    return this.token;
  }

  stop(): void {
    this.server?.close();
    this.server?.closeAllConnections?.();
    this.server = null;
  }
}
