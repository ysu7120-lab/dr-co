import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, existsSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Updater, compareVersions, ioFor, parseFeed } from "../src/updater.js";

const sha = (b: Buffer | string) => createHash("sha512").update(b).digest("hex");
function tmp(): string {
  return mkdtempSync(join(tmpdir(), "drco-upd-"));
}
function feedDir(version: string, body = `installer ${version}`) {
  const d = tmp();
  const file = `Dr.Co-Setup-${version}.exe`;
  writeFileSync(join(d, file), body);
  writeFileSync(join(d, "latest.json"), JSON.stringify({ version, file, sha512: sha(body), notes: "시험" }));
  return d;
}

describe("18단계 기준 2: 자동 업데이트와 되돌리기", () => {
  it("버전 비교", () => {
    expect(compareVersions("0.2.0", "0.1.9")).toBe(1);
    expect(compareVersions("0.10.0", "0.9.0")).toBe(1);
    expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
    expect(compareVersions("0.0.9", "0.1.0")).toBe(-1);
    expect(compareVersions("abc", "1.0.0")).toBeNull();
  });
  it("잘못된 업데이트 목록은 이유와 함께 거부한다(경로 탈출, 짧은 해시, 깨진 JSON)", () => {
    const ok = { version: "1.0.0", file: "Dr.Co-Setup-1.0.0.exe", sha512: "a".repeat(128) };
    expect(parseFeed(JSON.stringify(ok)).version).toBe("1.0.0");
    expect(() => parseFeed("{깨짐")).toThrow(/latest/);
    expect(() => parseFeed(JSON.stringify({ ...ok, file: "../evil.exe" }))).toThrow(/file/);
    expect(() => parseFeed(JSON.stringify({ ...ok, file: "a.bat" }))).toThrow(/file/);
    expect(() => parseFeed(JSON.stringify({ ...ok, sha512: "abc" }))).toThrow(/sha512/);
    expect(() => parseFeed(JSON.stringify({ ...ok, version: "latest" }))).toThrow(/version/);
  });
  it("새 버전이 있으면 받아서 해시를 확인하고, 없거나 같으면 알리지 않는다", async () => {
    const src = feedDir("0.2.0");
    const u = new Updater({ dir: tmp(), current: "0.1.0", io: ioFor(src) });
    const st = await u.check();
    expect(st.available?.version).toBe("0.2.0");
    const f = await u.download(st.available!);
    expect(readFileSync(f, "utf8")).toBe("installer 0.2.0");
    const same = new Updater({ dir: tmp(), current: "0.2.0", io: ioFor(src) });
    expect((await same.check()).available).toBeNull();
    const newer = new Updater({ dir: tmp(), current: "0.3.0", io: ioFor(src) });
    expect((await newer.check()).available).toBeNull();
  });
  it("바뀌었거나 손상된 설치 파일은 설치하지 않고 받은 파일도 남기지 않는다", async () => {
    const src = feedDir("0.2.0");
    writeFileSync(join(src, "Dr.Co-Setup-0.2.0.exe"), "누군가 바꾼 파일");
    const dir = tmp();
    const u = new Updater({ dir, current: "0.1.0", io: ioFor(src) });
    const st = await u.check();
    await expect(u.download(st.available!)).rejects.toThrow(/해시/);
    expect(readdirSync(dir).filter((n) => n.endsWith(".exe") || n.endsWith(".part"))).toEqual([]);
  });
  it("문제가 있는 버전에서 이전 버전으로 되돌리고, 되돌린 버전은 다시 올리지 않는다", async () => {
    const dir = tmp();
    const oldInstaller = join(tmp(), "old.exe");
    writeFileSync(oldInstaller, "installer 0.1.0");
    // 0.1.0 실행 중: 현재 설치 파일을 보관한 뒤 0.2.0 으로 올린다
    const src = feedDir("0.2.0");
    const u1 = new Updater({ dir, current: "0.1.0", io: ioFor(src) });
    u1.keepCurrent(oldInstaller);
    const st = await u1.check();
    const f = await u1.download(st.available!);
    u1.markApplied("0.2.0", f);
    u1.cleanDownloads();
    // 0.2.0 으로 다시 시작됨
    const u2 = new Updater({ dir, current: "0.2.0", io: ioFor(src) });
    const st2 = await u2.check();
    expect(st2.available).toBeNull();
    expect(st2.rollbackTo).toBe("0.1.0");
    const back = await u2.rollback();
    expect(back.version).toBe("0.1.0");
    expect(readFileSync(back.file, "utf8")).toBe("installer 0.1.0");
    // 0.1.0 으로 돌아온 뒤: 업데이트 목록은 여전히 0.2.0 이지만 건너뛴다
    const u3 = new Updater({ dir, current: "0.1.0", io: ioFor(src) });
    const st3 = await u3.check();
    expect(st3.available).toBeNull();
    expect(st3.skipped).toContain("0.2.0");
    // 더 새 버전(0.2.1)이 나오면 다시 알린다
    const src2 = feedDir("0.2.1");
    expect((await new Updater({ dir, current: "0.1.0", io: ioFor(src2) }).check()).available?.version).toBe("0.2.1");
  });
  it("이전 버전이 없으면 되돌릴 수 없다고 알린다", async () => {
    const u = new Updater({ dir: tmp(), current: "0.1.0", io: ioFor(feedDir("0.1.0")) });
    await expect(u.rollback()).rejects.toThrow(/이전 버전/);
  });
  it("보관한 설치 파일이 없어도 목록의 previous 로 되돌린다(해시 확인)", async () => {
    const src = feedDir("0.2.0");
    const old = "installer 0.1.0";
    writeFileSync(join(src, "Dr.Co-Setup-0.1.0.exe"), old);
    const f = JSON.parse(readFileSync(join(src, "latest.json"), "utf8"));
    f.previous = { version: "0.1.0", file: "Dr.Co-Setup-0.1.0.exe", sha512: sha(old) };
    writeFileSync(join(src, "latest.json"), JSON.stringify(f));
    const u = new Updater({ dir: tmp(), current: "0.2.0", io: ioFor(src) });
    expect((await u.check()).rollbackTo).toBe("0.1.0");
    const back = await u.rollback();
    expect(readFileSync(back.file, "utf8")).toBe(old);
    writeFileSync(join(src, "Dr.Co-Setup-0.1.0.exe"), "바뀜");
    const u2 = new Updater({ dir: tmp(), current: "0.2.0", io: ioFor(src) });
    await expect(u2.rollback()).rejects.toThrow(/해시/);
  });
  it("보관은 최근 3개까지만 한다", () => {
    const dir = tmp();
    const u = new Updater({ dir, current: "0.5.0", io: ioFor(tmp()) });
    const f = join(tmp(), "x.exe");
    writeFileSync(f, "x");
    for (const v of ["0.1.0", "0.2.0", "0.3.0", "0.4.0"]) u.markApplied(v, f);
    expect(readdirSync(join(dir, "kept")).sort()).toEqual(["Dr.Co-Setup-0.2.0.exe", "Dr.Co-Setup-0.3.0.exe", "Dr.Co-Setup-0.4.0.exe"]);
  });
  it("http 주소의 업데이트 위치도 같은 방식으로 읽는다", async () => {
    const src = feedDir("0.2.0");
    const srv = createServer((req, res) => {
      const name = decodeURIComponent((req.url ?? "/").slice(1));
      const p = join(src, name);
      if (name.includes("..") || !existsSync(p)) { res.statusCode = 404; res.end(); return; }
      res.end(readFileSync(p));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const port = (srv.address() as { port: number }).port;
      const u = new Updater({ dir: tmp(), current: "0.1.0", io: ioFor(`http://127.0.0.1:${port}/`) });
      const st = await u.check();
      expect(st.available?.version).toBe("0.2.0");
      expect(readFileSync(await u.download(st.available!), "utf8")).toBe("installer 0.2.0");
      const bad = new Updater({ dir: tmp(), current: "0.1.0", io: ioFor(`http://127.0.0.1:${port}/없는길`) });
      await expect(bad.check()).rejects.toThrow(/404/);
    } finally {
      srv.close();
    }
  });
});
