import { spawn } from "node:child_process";

/**
 * SQLite 를 읽는 일은 전부 별도 프로세스에서 한다. 이유는 두 가지다.
 *  - 시간 제한: node:sqlite 는 동기 호출이라 안에서 멈출 수 없다. 프로세스를 끝내면 확실히 멈춘다.
 *  - 격리: 쿼리가 무엇을 하든 앱 프로세스는 영향을 받지 않는다.
 * 자식 프로세스는 파일을 읽기 전용으로 열고(2층), 쓰기·구조 변경·연결 조작을 SQLite 권한 검사기로 거부한다.
 * 비밀번호·토큰 같은 이름의 열은 값을 NULL 로 돌려준다(별칭을 붙여도 소용없다. 검사기는 원래 열을 본다).
 */
export const CHILD_SOURCE = String.raw`
const { DatabaseSync, constants: C } = require("node:sqlite");
const { createHash } = require("node:crypto");
const { statSync } = require("node:fs");

const SENSITIVE = /(pass(word|wd)?|pwd|secret|token|api[_-]?key|private[_-]?key|credential|salt|비밀번호|암호)/i;
const ALLOW_ACTIONS = new Set([C.SQLITE_SELECT, C.SQLITE_READ, C.SQLITE_FUNCTION, C.SQLITE_RECURSIVE]);
const BAD_FUNCS = new Set(["load_extension", "readfile", "writefile", "edit", "fts3_tokenizer"]);

const READ_PRAGMAS = new Set(["table_info", "table_xinfo", "foreign_key_list", "index_list", "index_info", "index_xinfo"]);

function authorizer(code, a, b) {
  if (code === C.SQLITE_PRAGMA) return READ_PRAGMAS.has(String(a || "").toLowerCase()) ? C.SQLITE_OK : C.SQLITE_DENY;
  if (code === C.SQLITE_READ) return SENSITIVE.test(String(b || "")) ? C.SQLITE_IGNORE : C.SQLITE_OK;
  if (code === C.SQLITE_FUNCTION) return BAD_FUNCS.has(String(b || "").toLowerCase()) ? C.SQLITE_DENY : C.SQLITE_OK;
  return ALLOW_ACTIONS.has(code) ? C.SQLITE_OK : C.SQLITE_DENY;
}

function open(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA query_only = ON");
  db.setAuthorizer(authorizer);
  return db;
}

const qid = (s) => '"' + String(s).replace(/"/g, '""') + '"';
const norm = (v) => {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
  if (v instanceof Uint8Array) return "<BLOB " + v.length + " bytes>";
  return v;
};

function query(db, req) {
  const stmt = db.prepare(req.sql);
  // 두 번째 문장이 숨어 있으면 prepare 는 첫 문장만 잡는다. 입력과 다르면 거부한다.
  const strip = (s) => s.replace(/;\s*$/, "").trim();
  if (req.checkTail !== false && strip(stmt.sourceSQL) !== strip(req.sql)) throw new Error("문장이 여러 개다(한 번에 한 문장만)");
  stmt.setReadBigInts(true);
  const rows = [];
  let chars = 0, truncated = false, columns = null;
  for (const raw of stmt.iterate()) {
    if (!columns) columns = Object.keys(raw);
    if (rows.length >= req.maxRows) { truncated = true; break; }
    const row = {};
    for (const k of columns) row[k] = norm(raw[k]);
    const size = JSON.stringify(row).length;
    if (chars + size > req.maxChars) { truncated = true; break; }
    chars += size;
    rows.push(row);
  }
  return { columns: columns || [], rows, truncated };
}

function tables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
}

function schema(db) {
  const out = [];
  for (const name of tables(db)) {
    const cols = db.prepare("SELECT name, type, \"notnull\" AS nn, pk FROM pragma_table_info(" + "'" + name.replace(/'/g, "''") + "')").all();
    const fks = db.prepare("SELECT \"from\" AS col, \"table\" AS ref, \"to\" AS refcol FROM pragma_foreign_key_list('" + name.replace(/'/g, "''") + "')").all();
    const idx = db.prepare("SELECT name, \"unique\" AS u FROM pragma_index_list('" + name.replace(/'/g, "''") + "')").all();
    const rows = Number(db.prepare("SELECT count(*) n FROM " + qid(name)).get().n);
    out.push({
      name, rows,
      columns: cols.map((c) => ({ name: c.name, type: c.type, notNull: Number(c.nn) === 1, pk: Number(c.pk) > 0, sensitive: SENSITIVE.test(c.name) })),
      foreignKeys: fks.map((f) => ({ column: f.col, refTable: f.ref, refColumn: f.refcol })),
      indexes: idx.map((i) => ({ name: i.name, unique: Number(i.u) === 1 })),
    });
  }
  return out;
}

const WATERMARK = /(updated|modified|changed|created|date|time|at)$|^(date|time)/i;

function fingerprint(db, req) {
  const out = [];
  for (const name of tables(db)) {
    const cols = db.prepare("SELECT name, type FROM pragma_table_info('" + name.replace(/'/g, "''") + "')").all();
    const rows = Number(db.prepare("SELECT count(*) n FROM " + qid(name)).get().n);
    const wm = cols.filter((c) => WATERMARK.test(c.name) && !SENSITIVE.test(c.name)).map((c) => c.name);
    const marks = {};
    for (const w of wm) {
      const r = db.prepare("SELECT max(" + qid(w) + ") m FROM " + qid(name)).get();
      marks[w] = r.m === null ? null : String(r.m);
    }
    let hash = null;
    if (rows <= req.hashMaxRows) {
      const h = createHash("sha256");
      const use = cols.filter((c) => !SENSITIVE.test(c.name)).map((c) => qid(c.name));
      const sel = use.join(", ") || "1";
      // 열 수만큼만 정렬 기준에 넣는다(열이 1~2개인 테이블에서 "ORDER BY 3" 은 오류다)
      const order = use.length ? " ORDER BY " + use.map((_, i) => i + 1).join(", ") : "";
      const st = db.prepare("SELECT " + sel + " FROM " + qid(name) + order);
      st.setReadBigInts(true);
      for (const r of st.iterate()) h.update(JSON.stringify(r, (_k, v) => (typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? Buffer.from(v).toString("hex") : v)) + "\n");
      hash = h.digest("hex");
    }
    out.push({ name, rows, marks, hash });
  }
  const sd = createHash("sha256");
  for (const r of db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all()) sd.update(JSON.stringify([r.type, r.name, r.sql]) + "\n");
  return { schemaHash: sd.digest("hex"), tables: out };
}

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const t0 = Date.now();
  let res;
  try {
    const req = JSON.parse(input);
    const db = open(req.path);
    try {
      if (req.op === "query") res = { ok: true, ...query(db, req) };
      else if (req.op === "schema") res = { ok: true, tables: schema(db) };
      else if (req.op === "fingerprint") res = { ok: true, ...fingerprint(db, req) };
      else throw new Error("알 수 없는 작업");
    } finally {
      db.close();
    }
  } catch (e) {
    res = { ok: false, error: String((e && e.message) || e).slice(0, 300) };
  }
  res.ms = Date.now() - t0;
  process.stdout.write(JSON.stringify(res));
});
`;

export interface ChildRequest {
  op: "query" | "schema" | "fingerprint";
  path: string;
  sql?: string;
  maxRows?: number;
  maxChars?: number;
  hashMaxRows?: number;
  /** 시험용: 두 번째 문장 검사를 끈다(검사기만으로 막히는지 보려고) */
  checkTail?: boolean;
}

export type ChildResult = { ok: true; ms: number; [k: string]: unknown } | { ok: false; error: string; ms: number };

export class RunnerTimeout extends Error {
  constructor(readonly ms: number) {
    super(`시간 제한(${ms}ms)을 넘겨 중단했다`);
  }
}

/** 별도 프로세스에서 하나 실행한다. 시간이 지나면 프로세스를 끝낸다. */
export function runChild(req: ChildRequest, timeoutMs: number): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", CHILD_SOURCE], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", NODE_NO_WARNINGS: "1" },
    });
    let out = "";
    let err = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", () => {
      clearTimeout(timer);
      if (timedOut) return reject(new RunnerTimeout(timeoutMs));
      try {
        resolve(JSON.parse(out) as ChildResult);
      } catch {
        resolve({ ok: false, error: `자식 프로세스 오류: ${err.slice(0, 200) || "응답 없음"}`, ms: 0 });
      }
    });
    child.stdin.end(JSON.stringify(req));
  });
}
