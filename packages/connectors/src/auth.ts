import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { AuthError, type Connection } from "./types.js";
import { HttpError, type Http } from "./http.js";
import type { ConnStore } from "./store.js";
import type { TokenVault } from "./vault.js";

export const tokenKey = (connId: string) => `conn:${connId}:token`;
export const refreshKey = (connId: string) => `conn:${connId}:refresh`;

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
}

/** 토큰의 보관·읽기·갱신. 토큰은 보관소에만 있고, 만료 시각만 DB 에 둔다. */
export class Auth {
  constructor(private readonly store: ConnStore, private readonly vault: TokenVault, private readonly httpFor: (c: Connection) => Http, private readonly now: () => number = () => Date.now()) {}

  async saveToken(connId: string, access: string, o: { refresh?: string; expiresInSec?: number } = {}): Promise<void> {
    await this.vault.set(tokenKey(connId), access);
    if (o.refresh) await this.vault.set(refreshKey(connId), o.refresh);
    this.store.setTokenExpiry(connId, o.expiresInSec ? this.now() + o.expiresInSec * 1000 : null);
  }

  async forget(connId: string): Promise<void> {
    await this.vault.delete(tokenKey(connId));
    await this.vault.delete(refreshKey(connId));
  }

  /** 지금 쓸 액세스 토큰. 만료가 1분 안이면 사용자 개입 없이 갱신한다. 갱신이 안 되면 재연결이 필요하다고 표시한다. */
  async token(connId: string): Promise<string> {
    const c = this.store.get(connId);
    if (!c) throw new AuthError("연결이 없다");
    const exp = this.store.tokenExpiry(connId);
    if (c.config.auth === "oauth" && exp !== null && exp - 60_000 < this.now()) return this.refresh(c);
    const t = await this.vault.get(tokenKey(connId));
    if (!t) {
      this.store.setStatus(connId, "needs_reauth", { error: "저장된 토큰이 없다. 다시 연결해야 한다" });
      throw new AuthError("저장된 토큰이 없다. 다시 연결해야 한다");
    }
    return t;
  }

  private refreshing = new Map<string, Promise<string>>();

  /** 같은 연결의 갱신이 겹치면 하나만 보낸다(갱신 토큰이 한 번 쓰면 바뀌는 서비스에서 두 번째가 실패하지 않게) */
  refresh(c: Connection): Promise<string> {
    const cur = this.refreshing.get(c.id);
    if (cur) return cur;
    const p = this.doRefresh(c).finally(() => this.refreshing.delete(c.id));
    this.refreshing.set(c.id, p);
    return p;
  }

  private async doRefresh(c: Connection): Promise<string> {
    const o = c.config.oauth;
    const rt = await this.vault.get(refreshKey(c.id));
    if (!o || !rt) {
      this.store.setStatus(c.id, "needs_reauth", { error: "토큰이 만료됐고 갱신할 수 없다. 다시 연결해야 한다" });
      throw new AuthError("토큰이 만료됐고 갱신할 수 없다. 다시 연결해야 한다");
    }
    try {
      const secret = await this.vault.get(`conn:${c.id}:client_secret`);
      const r = await this.httpFor(c).request("POST", o.tokenUrl, { form: { grant_type: "refresh_token", refresh_token: rt, client_id: o.clientId, ...(secret ? { client_secret: secret } : {}) } });
      const d = r.data as TokenResponse;
      if (!d?.access_token) throw new AuthError("갱신 응답에 토큰이 없다");
      await this.saveToken(c.id, d.access_token, { refresh: d.refresh_token, expiresInSec: d.expires_in ?? 3600 });
      this.store.setStatus(c.id, "connected");
      return d.access_token;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // 서버가 갱신 토큰을 거절한 경우(400·401)에만 재연결이 필요하다. 네트워크 끊김·시간 초과·서버 오류는 다음에 다시 해 본다.
      const rejected = e instanceof AuthError || (e instanceof HttpError && (e.status === 400 || e.status === 401));
      if (!rejected) throw new Error(`토큰 갱신을 지금은 하지 못했다(${msg}). 다음 동기화 때 다시 해 본다`);
      this.store.setStatus(c.id, "needs_reauth", { error: `토큰 갱신에 실패했다(${msg}). 다시 연결해야 한다` });
      throw e instanceof AuthError ? e : new AuthError(`토큰 갱신에 실패했다: ${msg}`);
    }
  }
}

const b64url = (b: Buffer) => b.toString("base64url");

/**
 * 브라우저 로그인(OAuth 2.0 인가 코드 + PKCE, 루프백 주소로 받기). 로그인과 동의는 사용자가 브라우저에서 직접 한다.
 * `openBrowser` 는 인가 주소를 사용자의 브라우저로 연다(앱이 shell.openExternal 로 넘긴다).
 */
export async function oauthLogin(o: {
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  scopes: string[];
  http: Http;
  openBrowser: (url: string) => void | Promise<void>;
  timeoutMs?: number;
}): Promise<TokenResponse> {
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(createHash("sha256").update(verifier).digest());
  const state = b64url(randomBytes(16));
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const redirect = `http://127.0.0.1:${port}/callback`;
  try {
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("로그인 시간이 지났다")), o.timeoutMs ?? 300_000);
      server.on("request", (req, res) => {
        const u = new URL(req.url ?? "/", redirect);
        if (u.pathname !== "/callback") { res.statusCode = 404; res.end(); return; }
        const done = (msg: string, err?: Error, c?: string) => {
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end(msg);
          clearTimeout(timer);
          if (err) reject(err); else resolve(c as string);
        };
        if (u.searchParams.get("state") !== state) return done("잘못된 요청입니다.", new Error("state 가 맞지 않는다"));
        const err = u.searchParams.get("error");
        if (err) return done("로그인이 취소되었습니다.", new Error(`로그인 거부: ${err}`));
        const c = u.searchParams.get("code");
        if (!c) return done("코드가 없습니다.", new Error("인가 코드가 없다"));
        done("Dr.Co 연결이 끝났습니다. 이 창을 닫아도 됩니다.", undefined, c);
      });
      const a = new URL(o.authorizeUrl);
      a.searchParams.set("response_type", "code");
      a.searchParams.set("client_id", o.clientId);
      a.searchParams.set("redirect_uri", redirect);
      a.searchParams.set("scope", o.scopes.join(" "));
      a.searchParams.set("state", state);
      a.searchParams.set("code_challenge", challenge);
      a.searchParams.set("code_challenge_method", "S256");
      Promise.resolve(o.openBrowser(a.toString())).catch(reject);
    });
    const r = await o.http.request("POST", o.tokenUrl, { form: { grant_type: "authorization_code", code, redirect_uri: redirect, client_id: o.clientId, code_verifier: verifier, ...(o.clientSecret ? { client_secret: o.clientSecret } : {}) } });
    const d = r.data as TokenResponse;
    if (!d?.access_token) throw new Error("토큰 응답에 access_token 이 없다");
    return d;
  } finally {
    server.close();
  }
}
