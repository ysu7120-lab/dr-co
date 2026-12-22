import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { extname } from "node:path";
import { extractDocx, extractHwpx, extractLegacyOle, extractPptx, extractXlsx } from "./ooxml.js";
import { extractPdf } from "./pdf.js";
import { extractSqlite } from "./sqlite.js";
import { TEXT_INDEX_BYTES, extractText } from "./text.js";
import { fail, type ExtractOutcome } from "./types.js";

export type { ExtractOutcome, Segment, SkipReason } from "./types.js";

export type FileKind = "text" | "docx" | "xlsx" | "pptx" | "pdf" | "hwpx" | "hwp" | "legacy_office" | "sqlite" | "image" | "archive" | "executable" | "media" | "other";

const TEXT_EXT = new Set([
  "txt", "md", "markdown", "rst", "log", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "ini", "cfg", "conf", "xml", "html", "htm", "css", "scss",
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "py", "pyi", "ipynb", "java", "kt", "go", "rs", "c", "h", "cpp", "hpp", "cs", "rb", "php", "sh", "bat", "ps1", "sql",
  "vue", "svelte", "swift", "lua", "r", "gradle", "properties", "tex", "srt", "vtt", "gitignore", "env", "lock",
]);
const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "gif", "bmp", "webp", "heic", "tif", "tiff", "svg", "ico", "psd", "raw"]);
const ARCHIVE_EXT = new Set(["zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz", "iso", "cab"]);
const EXEC_EXT = new Set(["exe", "dll", "pyd", "so", "dylib", "msi", "bin", "o", "class", "jar", "pyc", "wasm", "woff", "woff2", "ttf", "otf", "flat", "lnk"]);
const MEDIA_EXT = new Set(["mp3", "wav", "flac", "m4a", "aac", "mp4", "mkv", "avi", "mov", "webm"]);

export function classify(name: string): { ext: string; kind: FileKind } {
  let ext = extname(name).slice(1).toLowerCase();
  if (ext === "" && name.startsWith(".")) ext = name.slice(1).toLowerCase(); // .gitignore 처럼 이름 전체가 점으로 시작하는 파일
  const base = name.toLowerCase();
  if (TEXT_EXT.has(ext) || ["readme", "makefile", "dockerfile", "license", "changelog"].includes(base)) return { ext, kind: "text" };
  if (ext === "docx") return { ext, kind: "docx" };
  if (ext === "xlsx" || ext === "xlsm") return { ext, kind: "xlsx" };
  if (ext === "pptx") return { ext, kind: "pptx" };
  if (ext === "pdf") return { ext, kind: "pdf" };
  if (ext === "hwpx") return { ext, kind: "hwpx" };
  if (ext === "hwp") return { ext, kind: "hwp" };
  if (["doc", "xls", "ppt"].includes(ext)) return { ext, kind: "legacy_office" };
  if (["db", "sqlite", "sqlite3", "db3"].includes(ext)) return { ext, kind: "sqlite" };
  if (IMAGE_EXT.has(ext)) return { ext, kind: "image" };
  if (ARCHIVE_EXT.has(ext)) return { ext, kind: "archive" };
  if (EXEC_EXT.has(ext)) return { ext, kind: "executable" };
  if (MEDIA_EXT.has(ext)) return { ext, kind: "media" };
  return { ext, kind: "other" };
}

/** 종류별 크기 상한. 넘으면 건너뛴다. */
export const SIZE_LIMIT: Partial<Record<FileKind, number>> = {
  text: 10 * 1024 * 1024, docx: 50 * 1024 * 1024, xlsx: 50 * 1024 * 1024, pptx: 80 * 1024 * 1024, pdf: 50 * 1024 * 1024, hwpx: 50 * 1024 * 1024,
};

/** 파일을 열어 앞부분을 읽는다. 확인 뒤에 바뀌거나 링크로 바뀐 파일은 읽지 않는다. */
function readHead(path: string, expectIno: number, max: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const st = fstatSync(fd);
    const l = lstatSync(path);
    if (l.isSymbolicLink() || st.ino !== l.ino || st.dev !== l.dev || (expectIno && st.ino !== expectIno)) throw Object.assign(new Error("changed"), { code: "CHANGED" });
    const n = Math.min(st.size, max);
    const buf = Buffer.alloc(n);
    const r = readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, r);
  } finally {
    closeSync(fd);
  }
}

export async function extractFile(path: string, kind: FileKind, size: number, ino: number): Promise<ExtractOutcome> {
  const limit = SIZE_LIMIT[kind];
  if (limit !== undefined && size > limit) return fail("skipped", "too_large");
  try {
    switch (kind) {
      case "text":
        return extractText(readHead(path, ino, TEXT_INDEX_BYTES), size);
      case "docx":
        return extractDocx(readHead(path, ino, size));
      case "xlsx":
        return extractXlsx(readHead(path, ino, size));
      case "pptx":
        return extractPptx(readHead(path, ino, size));
      case "hwpx":
        return extractHwpx(readHead(path, ino, size));
      case "hwp":
      case "legacy_office":
        return extractLegacyOle(readHead(path, ino, 16), extname(path).slice(1).toLowerCase());
      case "pdf":
        return await extractPdf(readHead(path, ino, size));
      case "sqlite":
        return extractSqlite(path);
      default:
        return fail("metadata", kind);
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "CHANGED") return fail("skipped", "changed_while_reading");
    return fail("skipped", "read_error");
  }
}
