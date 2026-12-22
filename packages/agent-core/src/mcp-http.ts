import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { BrainTool } from "./brain.js";
import { toJsonSchema } from "./tool-schema.js";

/**
 * Dr.Co 도구를 MCP(Streamable HTTP)로 내놓는 일회용 로컬 서버. 두뇌 한 번의 실행 동안만 산다.
 * - 127.0.0.1 에만 묶고, 실행마다 새 무작위 토큰(Authorization: Bearer)을 요구한다.
 * - 읽기 도구만 실행한다. 쓰기 도구는 승인 없이는 실행하지 않고 거부 목록에 남긴다(Codex 어댑터와 같은 규칙).
 */
export interface McpHttpServer {
  url: string;
  token: string;
  /** 호출이 거부된(승인이 필요한) 도구 이름 */
  denials: string[];
  /** 실행한 호출 수 */
  calls: number;
  close(): Promise<void>;
}

const MAX_BODY = 2 * 1024 * 1024;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("요청이 너무 크다"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export async function startMcpServer(serverName: string, tools: BrainTool[]): Promise<McpHttpServer> {
  const token = randomBytes(24).toString("hex");
  const want = Buffer.from(`Bearer ${token}`);
  const byName = new Map(tools.map((t) => [t.name, t] as const));
  const denials: string[] = [];
  const state = { calls: 0 };

  const handle = async (msg: any): Promise<unknown | null> => {
    const id = msg?.id;
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
    switch (msg?.method) {
      case "initialize":
        return reply({ protocolVersion: msg.params?.protocolVersion ?? "2025-03-26", capabilities: { tools: { listChanged: false } }, serverInfo: { name: serverName, version: "0.0.1" } });
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: toJsonSchema(t) })) });
      case "tools/call": {
        const t = byName.get(String(msg.params?.name));
        if (!t) return reply({ content: [{ type: "text", text: `알 수 없는 도구: ${String(msg.params?.name)}` }], isError: true });
        if (t.access !== "read") {
          denials.push(`mcp__drco__${t.name}`);
          return reply({ content: [{ type: "text", text: "이 도구는 승인이 필요하다. 승인되지 않아 실행하지 않았다." }], isError: true });
        }
        state.calls++;
        try {
          const r = await t.run((msg.params?.arguments ?? {}) as Record<string, unknown>);
          return reply({ content: [{ type: "text", text: r.text }], isError: r.isError === true });
        } catch (e) {
          return reply({ content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }], isError: true });
        }
      }
      default:
        return id === undefined ? null : fail(-32601, `지원하지 않는 메서드: ${String(msg?.method)}`);
    }
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const send = (status: number, body?: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body === undefined ? "" : JSON.stringify(body));
      };
      try {
        const auth = Buffer.from(req.headers.authorization ?? "");
        if (auth.length !== want.length || !timingSafeEqual(auth, want)) return send(401, { error: "unauthorized" });
        if (req.url !== "/mcp") return send(404, { error: "not found" });
        if (req.method === "DELETE") return send(200);
        if (req.method !== "POST") return send(405, { error: "method not allowed" });
        const body = JSON.parse(await readBody(req)) as unknown;
        if (Array.isArray(body)) {
          const out = (await Promise.all(body.map(handle))).filter((x) => x !== null);
          return out.length ? send(200, out) : send(202);
        }
        const out = await handle(body);
        return out === null ? send(202) : send(200, out);
      } catch (e) {
        return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: String(e) } });
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    token,
    denials,
    get calls() {
      return state.calls;
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}
