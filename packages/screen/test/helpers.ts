import { request } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../../../", import.meta.url));
export function tempDir(): string {
  const parent = join(REPO, "tests", ".screen-tmp");
  mkdirSync(parent, { recursive: true });
  return realpathSync.native(mkdtempSync(join(parent, "s-")));
}

/** 헤더를 마음대로 정해 보내는 요청(fetch 는 Host·Origin 을 못 바꾼다) */
export function post(port: number, o: { path?: string; method?: string; headers?: Record<string, string>; body?: string | Buffer; host?: string }): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const body = o.body ?? "";
    const req = request({ host: "127.0.0.1", port, path: o.path ?? "/v1/context", method: o.method ?? "POST", headers: { host: o.host ?? `127.0.0.1:${port}`, "content-length": String(Buffer.byteLength(body)), ...o.headers } }, (r) => {
      let text = "";
      r.on("data", (d) => (text += d));
      r.on("end", () => resolve({ status: r.statusCode ?? 0, headers: r.headers, text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
