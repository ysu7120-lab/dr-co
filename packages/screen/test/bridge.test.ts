import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeServer, EXTENSION_ORIGIN, type PageContext } from "../src/index.js";
import { REPO, post, tempDir } from "./helpers.js";

const OK = { type: "context", url: "https://example.com/page?token=SECRET#frag", title: "제목", selection: "선택한 글", body: "본문" };
let srv: BridgeServer | null = null;
afterEach(() => { srv?.stop(); srv = null; });

async function start(opts: { max?: number; rate?: number } = {}) {
  const dir = tempDir();
  const got: { c: PageContext; caller: string }[] = [];
  const bridgeFile = join(dir, "bridge.json");
  srv = new BridgeServer({ bridgeFile, allowedCallers: [EXTENSION_ORIGIN], onContext: (c, caller) => got.push({ c, caller }), maxBytes: opts.max, ratePerSec: opts.rate });
  await srv.start();
  const good = () => ({ "content-type": "application/json", authorization: `Bearer ${srv!.currentToken}`, "x-drco-caller": EXTENSION_ORIGIN });
  return { dir, got, bridgeFile, good, port: srv.port };
}

describe("기준 3: 인증 값이 없는 요청, 다른 프로그램·웹 페이지가 보낸 요청을 앱이 거부한다", () => {
  it("올바른 요청(인증 토큰 + 우리 확장 출처)만 받는다", async () => {
    const s = await start();
    const r = await post(s.port, { headers: s.good(), body: JSON.stringify(OK) });
    expect(r.status).toBe(200);
    expect(s.got.length).toBe(1);
    expect(s.got[0]!.c).toMatchObject({ url: "https://example.com/page?token=SECRET#frag", title: "제목", selection: "선택한 글" });
    expect(s.got[0]!.caller).toBe(EXTENSION_ORIGIN);
  });

  it("거부 목록: 어느 경우도 화면 쪽(onContext)으로 넘어가지 않는다", async () => {
    const s = await start({ rate: 1000 });
    const body = JSON.stringify(OK);
    const g = s.good();
    const cases: [string, number, Parameters<typeof post>[1]][] = [
      ["토큰 없음", 401, { headers: { "content-type": "application/json", "x-drco-caller": EXTENSION_ORIGIN }, body }],
      ["빈 토큰", 401, { headers: { ...g, authorization: "Bearer " }, body }],
      ["틀린 토큰", 401, { headers: { ...g, authorization: "Bearer " + "0".repeat(64) }, body }],
      ["Bearer 아닌 방식", 401, { headers: { ...g, authorization: `Basic ${Buffer.from("a:b").toString("base64")}` }, body }],
      ["토큰이 맞아도 Origin 이 있다(웹 페이지가 보낸 요청)", 403, { headers: { ...g, origin: "https://evil.example.com" }, body }],
      ["토큰이 맞아도 확장 출처로 위장한 Origin", 403, { headers: { ...g, origin: EXTENSION_ORIGIN.slice(0, -1) }, body }],
      ["Host 가 다르다(DNS 리바인딩)", 421, { headers: g, body, host: "evil.example.com" }],
      ["Host 포트가 다르다", 421, { headers: g, body, host: "127.0.0.1:1" }],
      ["호출한 확장 출처가 없다", 403, { headers: { ...g, "x-drco-caller": "" }, body }],
      ["다른 확장의 출처", 403, { headers: { ...g, "x-drco-caller": "chrome-extension://abcdefghijklmnopabcdefghijklmnop/" }, body }],
      ["웹 페이지 출처를 호출자로 적음", 403, { headers: { ...g, "x-drco-caller": "https://evil.example.com/" }, body }],
      ["GET", 404, { method: "GET", headers: g }],
      ["다른 경로", 404, { path: "/v1/other", headers: g, body }],
      ["JSON 이 아닌 형식", 415, { headers: { ...g, "content-type": "text/plain" }, body }],
      ["깨진 JSON", 400, { headers: g, body: "{not json" }],
      ["javascript: 주소", 400, { headers: g, body: JSON.stringify({ ...OK, url: "javascript:alert(1)" }) }],
      ["file: 주소", 400, { headers: g, body: JSON.stringify({ ...OK, url: "file:///C:/Windows/win.ini" }) }],
      ["type 이 다르다", 400, { headers: g, body: JSON.stringify({ ...OK, type: "exec" }) }],
      ["필드 모양이 틀렸다", 400, { headers: g, body: JSON.stringify({ ...OK, selection: 123 }) }],
      ["선택 영역이 너무 길다", 400, { headers: g, body: JSON.stringify({ ...OK, selection: "a".repeat(20_001) }) }],
    ];
    for (const [name, status, o] of cases) {
      const r = await post(s.port, o);
      expect(r.status, name).toBe(status);
      expect(r.headers["access-control-allow-origin"], name).toBeUndefined(); // 어떤 경우에도 CORS 허용 헤더가 없다
    }
    expect(s.got.length).toBe(0);
    expect(srv!.stats.accepted).toBe(0);
    // 웹 페이지의 사전 요청(OPTIONS)도 거부
    expect((await post(s.port, { method: "OPTIONS", headers: { origin: "https://evil.example.com", "access-control-request-method": "POST" } })).status).toBe(403);
  });

  it("너무 큰 요청은 받지 않고, 짧은 시간에 몰리면 속도를 제한한다", async () => {
    const s = await start({ max: 5000, rate: 4 }); // 첫 큰 요청도 속도 제한 칸을 하나 쓴다
    expect((await post(s.port, { headers: s.good(), body: JSON.stringify({ ...OK, body: "x".repeat(6000) }) })).status).toBe(413);
    expect(s.got.length).toBe(0);
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await post(s.port, { headers: s.good(), body: JSON.stringify(OK) })).status);
    expect(codes.filter((c) => c === 200).length).toBe(3);
    expect(codes.filter((c) => c === 429).length).toBe(3);
  });

  it("토큰은 앱을 켤 때마다 새로 만들어지고, 127.0.0.1 에서만 듣는다", async () => {
    const a = await start();
    const t1 = JSON.parse(readFileSync(a.bridgeFile, "utf8")).token as string;
    srv!.stop();
    const b = await start();
    const t2 = JSON.parse(readFileSync(b.bridgeFile, "utf8")).token as string;
    expect(t1).not.toBe(t2);
    expect(t1).toMatch(/^[0-9a-f]{64}$/);
    // 옛 토큰은 새 서버에서 거부된다
    expect((await post(b.port, { headers: { ...b.good(), authorization: `Bearer ${t1}` }, body: JSON.stringify(OK) })).status).toBe(401);
    const { networkInterfaces } = await import("node:os");
    const lan = Object.values(networkInterfaces()).flat().find((n) => n && n.family === "IPv4" && !n.internal);
    if (lan) {
      await expect(new Promise((res, rej) => { const q = require("node:net").connect(b.port, lan.address); q.on("connect", () => res("열림")); q.on("error", rej); })).rejects.toBeTruthy(); // 다른 PC·랜 주소로는 연결되지 않는다
    }
  });
});

/** 브라우저가 호스트를 띄우는 방식 그대로 표준 입출력으로 부른다 */
function callHost(o: { bridgeFile: string; callerArg: string | null; message: unknown }): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const args = [join(REPO, "packages", "screen", "host", "host.cjs"), ...(o.callerArg ? [o.callerArg] : []), "--parent-window=0"];
    const p = spawn(process.execPath, args, { env: { ...process.env, DRCO_BRIDGE_FILE: o.bridgeFile }, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    p.stdout.on("data", (d) => chunks.push(d));
    p.on("error", reject);
    p.on("close", () => {
      const b = Buffer.concat(chunks);
      resolve(JSON.parse(b.subarray(4, 4 + b.readUInt32LE(0)).toString("utf8")));
    });
    const m = Buffer.from(JSON.stringify(o.message), "utf8");
    const h = Buffer.alloc(4);
    h.writeUInt32LE(m.length, 0);
    p.stdin.end(Buffer.concat([h, m]));
  });
}

describe("네이티브 메시징 호스트(실제 프로세스)", () => {
  it("우리 확장이 부르면 앱에 전달되고 ok 를 돌려준다", async () => {
    const s = await start();
    const r = await callHost({ bridgeFile: s.bridgeFile, callerArg: EXTENSION_ORIGIN, message: OK });
    expect(r).toEqual({ ok: true });
    expect(s.got.length).toBe(1);
    expect(s.got[0]!.c.selection).toBe("선택한 글");
  });
  it("다른 확장·출처 없는 호출은 앱이 거부하고 호스트가 실패를 돌려준다", async () => {
    const s = await start();
    const bad = (await callHost({ bridgeFile: s.bridgeFile, callerArg: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/", message: OK })) as { ok: boolean; error?: string };
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("403");
    expect(((await callHost({ bridgeFile: s.bridgeFile, callerArg: null, message: OK })) as { ok: boolean }).ok).toBe(false);
    expect(s.got.length).toBe(0);
  });
  it("앱이 꺼져 있거나(접속 정보가 옛 것) 토큰이 틀리면 실패한다", async () => {
    const s = await start();
    const file = JSON.parse(readFileSync(s.bridgeFile, "utf8"));
    const { writeFileSync } = await import("node:fs");
    const stale = join(s.dir, "stale.json");
    writeFileSync(stale, JSON.stringify({ ...file, token: "f".repeat(64) }));
    const r1 = (await callHost({ bridgeFile: stale, callerArg: EXTENSION_ORIGIN, message: OK })) as { ok: boolean; error?: string };
    expect(r1).toMatchObject({ ok: false });
    expect(r1.error).toContain("401");
    srv!.stop();
    const r2 = (await callHost({ bridgeFile: s.bridgeFile, callerArg: EXTENSION_ORIGIN, message: OK })) as { ok: boolean };
    expect(r2.ok).toBe(false);
    expect(s.got.length).toBe(0);
  });

  it("등록이 만든 배치 파일로 불러도 된다: 한글·&·% 가 든 경로에서도 명령이 끼어들지 않고 앱에 전달된다", async () => {
    const s = await start();
    const { mkdirSync, existsSync } = await import("node:fs");
    const { registerNativeHost, unregisterNativeHost } = await import("../src/index.js");
    const odd = join(s.dir, "R&D 홍길동 100% & echo PWNED & cd");
    mkdirSync(odd, { recursive: true });
    const root = `HKCU\\Software\\DrCoTest${Date.now()}b`;
    const p = registerNativeHost({ dir: odd, hostScript: join(REPO, "packages", "screen", "host", "host.cjs"), nodeExe: process.execPath, bridgeFile: s.bridgeFile, regRoot: root });
    unregisterNativeHost(root);
    try { (await import("node:child_process")).execFileSync("reg.exe", ["delete", root, "/f"], { stdio: "ignore" }); } catch { /* 없다 */ }
    const out = await new Promise<{ ok: boolean; error?: string }>((resolve, reject) => {
      const c = spawn(`"${p.bat}"`, [EXTENSION_ORIGIN, "--parent-window=0"], { shell: true, stdio: ["pipe", "pipe", "pipe"], cwd: s.dir });
      const chunks: Buffer[] = [];
      c.stdout.on("data", (d) => chunks.push(d));
      c.on("error", reject);
      c.on("close", () => { const b = Buffer.concat(chunks); try { resolve(JSON.parse(b.subarray(4, 4 + b.readUInt32LE(0)).toString("utf8"))); } catch (e) { reject(new Error(`응답을 읽지 못했다: ${b.toString("utf8").slice(0, 200)}`)); } });
      const m = Buffer.from(JSON.stringify(OK), "utf8");
      const h = Buffer.alloc(4);
      h.writeUInt32LE(m.length, 0);
      c.stdin.end(Buffer.concat([h, m]));
    });
    expect(out).toEqual({ ok: true });
    expect(s.got.length).toBe(1);
    expect(existsSync(join(s.dir, "pwned.txt"))).toBe(false);
    expect(existsSync(join(odd, "pwned.txt"))).toBe(false);
  }, 30_000);
});

describe("앞 창 도우미(실제 PowerShell)", () => {
  it("시간 초과로 포기한 요청의 늦은 응답이 다음 요청에 섞이지 않는다", async () => {
    const { ForegroundProbe } = await import("../src/index.js");
    const probe = new ForegroundProbe(join(tempDir(), "helpers"));
    try {
      await probe.start();
      expect(await probe.query(1)).toBeNull(); // 1ms 안에는 못 온다: 포기
      for (let i = 0; i < 3; i++) {
        const fg = await probe.query(5000);
        expect(fg).not.toBeNull();
        expect(typeof fg!.exe).toBe("string");
        expect(Number.isFinite(fg!.hwnd)).toBe(true);
      }
      expect(await probe.restore(0, 5000)).toBe(false); // 없는 창: 돌아가지 못한다(질의 응답과 섞이지 않는다)
      expect((await probe.query(5000))?.exe).toBeTypeOf("string");
      // 멈췄다가 곧바로 다시 시작해도 새 도우미가 살아 있다
      probe.stop();
      expect((await probe.query(8000))?.exe).toBeTypeOf("string");
    } finally {
      probe.stop();
    }
  }, 60_000);
});
