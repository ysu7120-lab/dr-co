import type { ExtractOutcome, Segment } from "./types.js";
import { fail } from "./types.js";

const MAX_PAGES = 300;
const TIMEOUT_MS = 30_000;

type PdfModule = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
let mod: Promise<PdfModule> | null = null;
const load = () => (mod ??= import("pdfjs-dist/legacy/build/pdf.mjs"));

export async function extractPdf(buf: Buffer): Promise<ExtractOutcome> {
  if (buf.subarray(0, 1024).indexOf("%PDF-") < 0) return fail("skipped", "corrupt");
  let timer: NodeJS.Timeout | undefined;
  try {
    const pdfjs = await load();
    const task = pdfjs.getDocument({
      data: new Uint8Array(buf), useSystemFonts: false, disableFontFace: true, isEvalSupported: false, verbosity: 0,
    } as never);
    const work = (async (): Promise<ExtractOutcome> => {
      const doc = await task.promise;
      const segments: Segment[] = [];
      const pages = Math.min(doc.numPages, MAX_PAGES);
      for (let p = 1; p <= pages; p++) {
        const page = await doc.getPage(p);
        const tc = await page.getTextContent();
        let line = "";
        const lines: string[] = [];
        for (const it of tc.items as { str?: string; hasEOL?: boolean }[]) {
          line += (it.str ?? "") + (it.hasEOL ? "" : " ");
          if (it.hasEOL) {
            lines.push(line.trim());
            line = "";
          }
        }
        if (line.trim()) lines.push(line.trim());
        const text = lines.filter(Boolean).join("\n");
        if (text) segments.push({ loc: `쪽 ${p}`, text });
      }
      await doc.destroy();
      if (segments.length === 0) return fail("skipped", "empty"); // 스캔본(글자 층 없음)
      return { ok: true, segments, truncated: doc.numPages > MAX_PAGES };
    })();
    const timeout = new Promise<ExtractOutcome>((resolve) => {
      timer = setTimeout(() => {
        void task.destroy();
        resolve(fail("skipped", "timeout"));
      }, TIMEOUT_MS);
    });
    return await Promise.race([work, timeout]);
  } catch (e) {
    const name = (e as { name?: string })?.name ?? "";
    if (/Password/i.test(name)) return fail("skipped", "encrypted");
    return fail("skipped", "corrupt");
  } finally {
    if (timer) clearTimeout(timer);
  }
}
