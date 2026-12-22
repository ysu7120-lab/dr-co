import { AuthError } from "./types.js";

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface HttpResponse {
  status: number;
  data: unknown;
  headers: Headers;
}

const isLocal = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "[::1]";

/**
 * 연결 하나가 쓰는 HTTP. 설정한 서버 주소의 호스트로만 요청하고(토큰이 다른 호스트로 나가지 않게 리다이렉트도 따르지 않는다),
 * https 만 쓴다(시험용 localhost 만 예외). 응답 본문·헤더·토큰은 로그에 남기지 않는다.
 */
export class Http {
  requests = 0;
  constructor(private readonly allowedOrigins: string[], private readonly timeoutMs = 15_000, private readonly fetchImpl: typeof fetch = fetch) {}

  private check(url: string): URL {
    const u = new URL(url);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocal(u.hostname))) throw new Error(`https 가 아닌 주소는 쓰지 않는다: ${u.origin}`);
    if (!this.allowedOrigins.includes(u.origin)) throw new Error(`연결에 설정하지 않은 호스트다: ${u.origin}`);
    return u;
  }

  async request(method: string, url: string, o: { headers?: Record<string, string>; body?: unknown; form?: Record<string, string> } = {}): Promise<HttpResponse> {
    const u = this.check(url);
    this.requests++;
    const headers: Record<string, string> = { accept: "application/json", "user-agent": "Dr.Co", ...o.headers };
    let body: string | undefined;
    if (o.form) { headers["content-type"] = "application/x-www-form-urlencoded"; body = new URLSearchParams(o.form).toString(); }
    else if (o.body !== undefined) { headers["content-type"] = "application/json"; body = JSON.stringify(o.body); }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const r = await this.fetchImpl(u, { method, headers, body, redirect: "manual", signal: ctl.signal });
      if (r.status >= 300 && r.status < 400) throw new HttpError(r.status, "리다이렉트는 따르지 않는다");
      let data: unknown = null;
      const text = await r.text();
      if (text) { try { data = JSON.parse(text); } catch { data = text; } }
      if (r.status === 401) throw new AuthError("인증이 거부됐다(토큰이 만료됐거나 취소됐다)", 401);
      const rateLimited = r.status === 429 || (r.status === 403 && /rate limit/i.test(String(typeof data === "string" ? data : JSON.stringify(data ?? ""))));
      if (rateLimited) throw new HttpError(429, `요청 한도에 걸렸다${r.headers.get("retry-after") ? `(${r.headers.get("retry-after")}초 뒤 재시도)` : ""}`);
      // 403 은 "이 항목에 권한이 없다"일 수 있다(파일 하나, 조직 하나). 연결 전체를 다시 연결하라고 하지 않고 오류로만 알린다.
      if (r.status === 403) throw new HttpError(403, "권한이 없다(토큰의 권한 범위나 접근 권한을 확인한다)");
      if (r.status >= 400) throw new HttpError(r.status, `서버 오류 ${r.status}`);
      return { status: r.status, data, headers: r.headers };
    } catch (e) {
      if ((e as Error).name === "AbortError") throw new HttpError(0, "응답 시간이 지났다");
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  get(url: string, headers?: Record<string, string>) { return this.request("GET", url, { headers }); }
  post(url: string, body: unknown, headers?: Record<string, string>) { return this.request("POST", url, { body, headers }); }
}
