/**
 * 1층 방어: 글자만 보고 거르는 검사. 읽기 쿼리(SELECT/WITH/VALUES) 한 문장만 통과시킨다.
 * 문자열·주석·따옴표 식별자 안의 내용은 보지 않고, 나머지에서 쓰기·구조 변경·호출 키워드를 찾는다.
 * 이 검사가 뚫려도 2층(읽기 전용으로 연 연결 + SQLite 권한 검사기)이 같은 것을 거부한다.
 */
export type SqlCheck = { ok: true; sql: string } | { ok: false; reason: string };

/** 단어로 나타나면 거부하는 것. 쓰기, 구조 변경, 연결 조작, 저장 프로시저·함수 호출, 파일 접근.
 * begin·commit·savepoint 처럼 열 이름으로도 쓰이는 말은 여기서 막지 않는다(2층이 거부한다). */
const FORBIDDEN = [
  "insert", "update", "delete", "drop", "alter", "create", "truncate", "merge", "upsert",
  "attach", "detach", "pragma", "vacuum", "reindex",
  "grant", "revoke", "call", "exec", "execute", "into",
  "load_extension", "readfile", "writefile", "fts3_tokenizer",
];
const FORBIDDEN_RE = new RegExp(`(?<![\\p{L}\\p{N}_$@#])(?:${FORBIDDEN.join("|")})(?![\\p{L}\\p{N}_$])`, "iu");

/** 문자열·주석·따옴표 식별자를 공백으로 바꾼다. 끝나지 않은 문자열이나 주석은 거부 사유다. */
function blank(sql: string): { ok: true; text: string } | { ok: false; reason: string } {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i] as string;
    const n = sql[i + 1];
    if (c === "-" && n === "-") {
      const e = sql.indexOf("\n", i);
      i = e < 0 ? sql.length : e;
      out += " ";
    } else if (c === "/" && n === "*") {
      const e = sql.indexOf("*/", i + 2);
      if (e < 0) return { ok: false, reason: "끝나지 않은 주석" };
      i = e + 2;
      out += " ";
    } else if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1;
      for (;;) {
        if (j >= sql.length) return { ok: false, reason: "끝나지 않은 따옴표" };
        if (sql[j] === close) {
          if (close !== "]" && sql[j + 1] === close) { j += 2; continue; } // '' 로 쓴 따옴표
          break;
        }
        j++;
      }
      i = j + 1;
      out += c === "'" ? " '' " : ` "x" `;
    } else {
      out += c;
      i++;
    }
  }
  return { ok: true, text: out };
}

export function checkReadOnlySql(input: string): SqlCheck {
  if (typeof input !== "string") return { ok: false, reason: "SQL 이 글이 아니다" };
  if (input.includes("\0")) return { ok: false, reason: "NUL 문자" };
  if (input.length > 20_000) return { ok: false, reason: "SQL 이 너무 길다" };
  const b = blank(input);
  if (!b.ok) return b;
  const body = b.text.trim().replace(/;\s*$/, "").trim();
  if (!body) return { ok: false, reason: "비어 있다" };
  if (body.includes(";")) return { ok: false, reason: "문장이 여러 개다(한 번에 한 문장만)" };
  const first = /^\(*\s*([A-Za-z]+)/.exec(body)?.[1]?.toLowerCase();
  if (first !== "select" && first !== "with" && first !== "values") return { ok: false, reason: `읽기 쿼리(SELECT)가 아니다: ${first ?? "?"}` };
  const bad = FORBIDDEN_RE.exec(body);
  if (bad) return { ok: false, reason: `허용되지 않는 키워드: ${bad[0].toLowerCase()}` };
  return { ok: true, sql: input.trim().replace(/;\s*$/, "").trim() };
}
