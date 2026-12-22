import { unzipSync, type UnzipFileInfo } from "fflate";
import type { ExtractOutcome, Segment } from "./types.js";
import { fail } from "./types.js";

const MAX_ENTRY_BYTES = 80 * 1024 * 1024; // 압축을 풀었을 때 항목 하나의 상한(압축 폭탄 방어)

const isOle = (b: Buffer) => b.length > 8 && b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0;
const isZip = (b: Buffer) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b;

function decodeXml(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

/** 필요한 항목만 풀고, 항목이 너무 크면 거부한다. */
function unzipOnly(buf: Buffer, want: (name: string) => boolean): Record<string, Uint8Array> {
  return unzipSync(buf, { filter: (f: UnzipFileInfo) => want(f.name) && f.originalSize <= MAX_ENTRY_BYTES });
}
const str = (u: Uint8Array | undefined): string => (u ? new TextDecoder("utf-8").decode(u) : "");

/** OOXML/HWPX 의 공통 관문: 형식과 암호 여부를 가린다. */
function gate(buf: Buffer, ext: string): ExtractOutcome | null {
  if (isOle(buf)) {
    // .docx 인데 OLE 이면 암호가 걸린 문서, 확장자가 옛 형식이면 옛 Office
    return ["docx", "xlsx", "pptx", "hwpx"].includes(ext) ? fail("skipped", "encrypted") : fail("skipped", ext === "hwp" ? "hwp5_unsupported" : "legacy_office");
  }
  if (!isZip(buf)) return fail("skipped", "corrupt");
  return null;
}

export function extractDocx(buf: Buffer): ExtractOutcome {
  const g = gate(buf, "docx");
  if (g) return g;
  try {
    const files = unzipOnly(buf, (n) => /^word\/(document|footnotes|endnotes|comments|header\d*|footer\d*)\.xml$/.test(n));
    if (!files["word/document.xml"]) return fail("skipped", "corrupt");
    const segments: Segment[] = [];
    const paragraphs = (xml: string): string[] =>
      xml.split(/<\/w:p>/).map((p) =>
        decodeXml(
          [...p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g)]
            .map((m) => (m[1] !== undefined ? m[1] : m[0].startsWith("<w:tab") ? " " : "\n"))
            .join(""),
        ).trim(),
      ).filter(Boolean);
    const body = paragraphs(str(files["word/document.xml"]));
    for (let i = 0; i < body.length; i += 8) {
      segments.push({ loc: `문단 ${i + 1}-${Math.min(body.length, i + 8)}`, text: body.slice(i, i + 8).join("\n") });
    }
    for (const [name, label] of [["word/footnotes.xml", "각주"], ["word/comments.xml", "메모"]] as const) {
      const t = paragraphs(str(files[name])).join("\n");
      if (t) segments.push({ loc: label, text: t });
    }
    return segments.length ? { ok: true, segments, truncated: false } : fail("skipped", "empty");
  } catch {
    return fail("skipped", "corrupt");
  }
}

export function extractXlsx(buf: Buffer): ExtractOutcome {
  const g = gate(buf, "xlsx");
  if (g) return g;
  try {
    const files = unzipOnly(buf, (n) => /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(n));
    if (!files["xl/workbook.xml"]) return fail("skipped", "corrupt");
    const shared: string[] = [];
    for (const si of str(files["xl/sharedStrings.xml"]).matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      shared.push(decodeXml([...(si[1] as string).matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join("")));
    }
    const rels = new Map<string, string>();
    for (const m of str(files["xl/_rels/workbook.xml.rels"]).matchAll(/<Relationship\b[^>]*>/g)) {
      const id = /Id="([^"]+)"/.exec(m[0])?.[1];
      const target = /Target="([^"]+)"/.exec(m[0])?.[1];
      if (id && target) rels.set(id, target.replace(/^\/?(xl\/)?/, "xl/"));
    }
    const segments: Segment[] = [];
    let n = 0;
    for (const m of str(files["xl/workbook.xml"]).matchAll(/<sheet\b[^>]*>/g)) {
      n++;
      const name = decodeXml(/name="([^"]*)"/.exec(m[0])?.[1] ?? `시트${n}`);
      const rid = /r:id="([^"]+)"/.exec(m[0])?.[1] ?? "";
      const xml = str(files[rels.get(rid) ?? `xl/worksheets/sheet${n}.xml`]);
      const rows: string[] = [];
      for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
        const cells: string[] = [];
        for (const c of (row[1] as string).matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          const attrs = c[1] as string;
          const inner = c[2] ?? "";
          const ref = /r="([A-Z]+\d+)"/.exec(attrs)?.[1] ?? "";
          const type = /t="([^"]+)"/.exec(attrs)?.[1];
          let v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
          if (type === "s" && v !== undefined) v = shared[Number(v)];
          else if (type === "inlineStr") v = decodeXml([...inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((x) => x[1]).join(""));
          else if (v !== undefined) v = decodeXml(v);
          if (v !== undefined && String(v).trim() !== "") cells.push(`${ref}: ${v}`);
        }
        if (cells.length) rows.push(cells.join(" | "));
      }
      for (let i = 0; i < rows.length; i += 30) {
        segments.push({ loc: `시트 ${name}`, text: rows.slice(i, i + 30).join("\n") });
      }
    }
    return segments.length ? { ok: true, segments, truncated: false } : fail("skipped", "empty");
  } catch {
    return fail("skipped", "corrupt");
  }
}

export function extractPptx(buf: Buffer): ExtractOutcome {
  const g = gate(buf, "pptx");
  if (g) return g;
  try {
    const files = unzipOnly(buf, (n) => /^ppt\/(slides|notesSlides)\/[^/]+\.xml$/.test(n));
    const slides = Object.keys(files)
      .filter((n) => n.startsWith("ppt/slides/"))
      .sort((a, b) => Number(/(\d+)\.xml$/.exec(a)?.[1]) - Number(/(\d+)\.xml$/.exec(b)?.[1]));
    if (slides.length === 0) return fail("skipped", "corrupt");
    const segments: Segment[] = [];
    for (const name of slides) {
      const no = /(\d+)\.xml$/.exec(name)?.[1];
      const grab = (xml: string) =>
        xml.split(/<\/a:p>/).map((p) => decodeXml([...p.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => m[1]).join(""))).map((s) => s.trim()).filter(Boolean).join("\n");
      const text = grab(str(files[name]));
      const notes = grab(str(files[`ppt/notesSlides/notesSlide${no}.xml`]));
      const all = [text, notes ? `(발표자 메모) ${notes}` : ""].filter(Boolean).join("\n");
      if (all) segments.push({ loc: `슬라이드 ${no}`, text: all });
    }
    return segments.length ? { ok: true, segments, truncated: false } : fail("skipped", "empty");
  } catch {
    return fail("skipped", "corrupt");
  }
}

/** HWPX(한글 문서의 XML 기반 형식). 본문 구역과 미리보기 글을 읽는다. 실제 한글 파일로는 시험하지 못했다. */
export function extractHwpx(buf: Buffer): ExtractOutcome {
  const g = gate(buf, "hwpx");
  if (g) return g;
  try {
    const files = unzipOnly(buf, (n) => /^(Contents\/section\d+\.xml|Preview\/PrvText\.txt)$/i.test(n));
    const sections = Object.keys(files).filter((n) => /section\d+\.xml$/i.test(n)).sort();
    const segments: Segment[] = [];
    for (const name of sections) {
      const xml = str(files[name]);
      const paras = xml.split(/<\/hp:p>/).map((p) => decodeXml([...p.matchAll(/<hp:t>([\s\S]*?)<\/hp:t>/g)].map((m) => m[1]).join(""))).map((s) => s.trim()).filter(Boolean);
      for (let i = 0; i < paras.length; i += 8) segments.push({ loc: `구역 ${/section(\d+)/i.exec(name)?.[1]} 문단 ${i + 1}`, text: paras.slice(i, i + 8).join("\n") });
    }
    if (segments.length === 0) {
      const prv = str(files["Preview/PrvText.txt"]).trim();
      if (prv) segments.push({ loc: "미리보기", text: prv });
    }
    return segments.length ? { ok: true, segments, truncated: false } : fail("skipped", "empty");
  } catch {
    return fail("skipped", "corrupt");
  }
}

export function extractLegacyOle(buf: Buffer, ext: string): ExtractOutcome {
  return isOle(buf) ? fail("skipped", ext === "hwp" ? "hwp5_unsupported" : "legacy_office") : fail("skipped", "corrupt");
}
