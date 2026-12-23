import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * 자동 업데이트(서명 없는 배포용). 업데이트 위치(주소 또는 폴더)에 `latest.json` 과 설치 파일이 있다.
 * latest.json: { "version": "0.2.0", "file": "Dr.Co-Setup-0.2.0.exe", "sha512": "<hex>", "notes": "..." }
 * 받은 파일은 sha512 가 맞을 때만 쓴다. 적용한 설치 파일은 보관해 두었다가 문제가 있는 버전에서 이전 버전으로 되돌린다.
 */
export interface Feed {
  version: string;
  file: string;
  sha512: string;
  notes?: string;
  /** 바로 앞 버전(설치 파일을 보관하지 못했을 때 되돌릴 곳) */
  previous?: { version: string; file: string; sha512: string };
}
export interface UpdateIO {
  /** latest.json 의 글 */
  readFeed(): Promise<string>;
  /** 설치 파일을 dest 에 받는다 */
  fetchFile(name: string, dest: string): Promise<void>;
}

export function parseVersion(v: string): [number, number, number] | null {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
/** a 가 b 보다 새 버전이면 1, 같으면 0, 오래되면 -1. 읽을 수 없으면 null */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as number) > (y[i] as number) ? 1 : -1;
  return 0;
}

export function parseFeed(text: string): Feed {
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("업데이트 목록(latest.json)을 읽지 못했다");
  }
  const f = raw as Partial<Feed>;
  if (!f || typeof f.version !== "string" || !parseVersion(f.version)) throw new Error("업데이트 목록에 올바른 version 이 없다");
  if (typeof f.file !== "string" || !/^[\w .()-]+\.exe$/i.test(f.file) || f.file.includes("..")) throw new Error("업데이트 목록의 file 이 올바르지 않다");
  if (typeof f.sha512 !== "string" || !/^[0-9a-f]{128}$/i.test(f.sha512)) throw new Error("업데이트 목록의 sha512 가 올바르지 않다");
  let previous: Feed["previous"];
  if (f.previous !== undefined) {
    const p = parseFeed(JSON.stringify({ ...f.previous, notes: undefined }));
    previous = { version: p.version, file: p.file, sha512: p.sha512 };
  }
  return { version: f.version.replace(/^v/, ""), file: f.file, sha512: f.sha512.toLowerCase(), notes: typeof f.notes === "string" ? f.notes.slice(0, 2000) : undefined, previous };
}

export function sha512OfFile(file: string): string {
  return createHash("sha512").update(readFileSync(file)).digest("hex");
}

export interface UpdateStatus {
  current: string;
  available: Feed | null;
  /** 되돌리기를 눌렀던 버전: 자동으로 다시 올리지 않는다 */
  skipped: string[];
  /** 되돌릴 수 있는 이전 버전 */
  rollbackTo: string | null;
}

interface History {
  /** 적용(설치)한 버전들의 설치 파일. 버전 오름차순 */
  kept: { version: string; file: string }[];
  skipped: string[];
}

export class Updater {
  private readonly dir: string;
  constructor(private readonly o: { dir: string; current: string; io: UpdateIO }) {
    this.dir = o.dir;
    mkdirSync(join(this.dir, "kept"), { recursive: true });
  }
  private histFile(): string {
    return join(this.dir, "history.json");
  }
  private history(): History {
    try {
      const h = JSON.parse(readFileSync(this.histFile(), "utf8")) as History;
      return { kept: Array.isArray(h.kept) ? h.kept.filter((k) => existsSync(k.file)) : [], skipped: Array.isArray(h.skipped) ? h.skipped : [] };
    } catch {
      return { kept: [], skipped: [] };
    }
  }
  private save(h: History): void {
    const tmp = this.histFile() + ".tmp";
    writeFileSync(tmp, JSON.stringify(h, null, 1));
    renameSync(tmp, this.histFile());
  }

  /** 지금 버전보다 새 버전이 있는지 본다(받지는 않는다). 되돌린 버전은 새 버전으로 치지 않는다. */
  async check(): Promise<UpdateStatus> {
    const h = this.history();
    const feed = parseFeed(await this.o.io.readFeed());
    const newer = compareVersions(feed.version, this.o.current) === 1 && !h.skipped.includes(feed.version);
    const older = h.kept.filter((k) => compareVersions(k.version, this.o.current) === -1).sort((a, b) => compareVersions(b.version, a.version) ?? 0);
    return { current: this.o.current, available: newer ? feed : null, skipped: h.skipped, rollbackTo: older[0]?.version ?? (feed.previous && compareVersions(feed.previous.version, this.o.current) === -1 ? feed.previous.version : null) };
  }

  /** 새 버전의 설치 파일을 받아 sha512 를 확인한다. 맞지 않으면 지우고 오류를 낸다. 돌려주는 값은 설치 파일 경로. */
  async download(feed: Feed): Promise<string> {
    const dest = join(this.dir, `Dr.Co-Setup-${feed.version}.exe`);
    const part = dest + ".part";
    try {
      await this.o.io.fetchFile(feed.file, part);
      if (sha512OfFile(part) !== feed.sha512) throw new Error("받은 설치 파일이 업데이트 목록의 해시와 다르다(손상되었거나 바뀌었다). 설치하지 않는다");
      renameSync(part, dest);
    } catch (e) {
      if (existsSync(part)) unlinkSync(part);
      throw e;
    }
    return dest;
  }

  /**
   * 설치 직전에 호출한다. 받은 설치 파일을 보관 폴더에 복사해 두어, 이 버전이 문제일 때 다시 쓸 수 있게 한다.
   * (현재 실행 중인 버전의 설치 파일은 보관되어 있어야 되돌릴 수 있다: 아래 `keepCurrent`)
   */
  markApplied(version: string, file: string): void {
    const h = this.history();
    const keep = join(this.dir, "kept", `Dr.Co-Setup-${version}.exe`);
    if (file !== keep) copyFileSync(file, keep);
    h.kept = [...h.kept.filter((k) => k.version !== version), { version, file: keep }].sort((a, b) => compareVersions(a.version, b.version) ?? 0);
    // 보관은 최근 3개까지
    while (h.kept.length > 3) {
      const old = h.kept.shift()!;
      try { unlinkSync(old.file); } catch { /* 이미 없다 */ }
    }
    this.save(h);
  }
  /** 지금 실행 중인 버전의 설치 파일을 보관한다(처음 설치한 설치 파일을 사용자가 넣어 줄 때, 또는 업데이트 직전). */
  keepCurrent(file: string): void {
    this.markApplied(this.o.current, file);
  }

  /**
   * 이전 버전의 설치 파일 경로를 돌려주고, 지금 버전을 "건너뛸 버전"으로 적어 자동으로 다시 올리지 않게 한다.
   * 보관한 설치 파일이 없으면 업데이트 목록의 previous 를 받아(해시 확인) 쓴다.
   */
  async rollback(): Promise<{ version: string; file: string }> {
    const h = this.history();
    let target: { version: string; file: string } | undefined = h.kept.filter((k) => compareVersions(k.version, this.o.current) === -1).sort((a, b) => compareVersions(b.version, a.version) ?? 0)[0];
    if (!target) {
      let prev: Feed["previous"];
      try { prev = parseFeed(await this.o.io.readFeed()).previous; } catch { prev = undefined; }
      if (!prev || compareVersions(prev.version, this.o.current) !== -1) throw new Error("되돌릴 이전 버전의 설치 파일이 없다");
      const file = await this.download({ version: prev.version, file: prev.file, sha512: prev.sha512 });
      this.markApplied(prev.version, file);
      target = { version: prev.version, file: this.history().kept.find((k) => k.version === prev!.version)!.file };
    }
    const h2 = this.history();
    if (!h2.skipped.includes(this.o.current)) h2.skipped.push(this.o.current);
    this.save(h2);
    return target;
  }

  /** 받아 둔 설치 파일 중 보관 폴더에 없는 것(적용 전 받은 것)을 정리한다. */
  cleanDownloads(): void {
    for (const n of readdirSync(this.dir)) {
      const p = join(this.dir, n);
      if (/^Dr\.Co-Setup-.*\.exe(\.part)?$/.test(n) && statSync(p).isFile()) try { unlinkSync(p); } catch { /* 쓰는 중 */ }
    }
  }
}

/** 업데이트 위치가 폴더면 파일을 복사하고, http(s) 주소면 내려받는다. */
export function ioFor(source: string): UpdateIO {
  if (/^https?:\/\//i.test(source)) {
    const base = source.replace(/\/+$/, "");
    const get = async (u: string): Promise<Response> => {
      const r = await fetch(u, { signal: AbortSignal.timeout(120_000) });
      if (!r.ok) throw new Error(`업데이트 위치에서 ${r.status} 응답: ${u}`);
      return r;
    };
    return {
      readFeed: async () => (await get(`${base}/latest.json`)).text(),
      fetchFile: async (name, dest) => writeFileSync(dest, Buffer.from(await (await get(`${base}/${encodeURIComponent(name)}`)).arrayBuffer())),
    };
  }
  return {
    readFeed: async () => readFileSync(join(source, "latest.json"), "utf8"),
    fetchFile: async (name, dest) => copyFileSync(join(source, name), dest),
  };
}
