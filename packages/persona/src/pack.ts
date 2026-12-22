import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const words = z.array(z.string().min(1).max(40)).max(60).default([]);

const AgentSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,40}$/),
  name: z.string().min(1).max(40),
  /** code: 코드 프로젝트, documents: 문서 묶음, database: 연결한 DB, folder: 허락한 폴더 */
  applies_to: z.enum(["code", "documents", "database", "folder"]),
  when: z.object({ text_words: words, min_files: z.number().int().min(1).max(1000).default(1) }).optional(),
  role: z.string().min(1).max(400),
  tools: z.array(z.string()).default([]),
  output: z.string().max(200).default(""),
});

export const PackSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,30}$/),
  name: z.string().min(1).max(30),
  description: z.string().max(200).default(""),
  signals: z
    .object({ extensions: words, path_words: words, text_words: words, db_words: words, project_kinds: z.array(z.enum(["code", "documents"])).default([]) })
    .partial()
    .default({}),
  agents: z.array(AgentSchema).max(12).default([]),
  lens: z.object({ title: z.string().max(40), groups: z.array(z.object({ title: z.string().min(1).max(40), match: z.array(z.string().min(1).max(40)).min(1).max(30) })).max(6).default([]) }).optional(),
  routines: z.array(z.object({ name: z.string(), weekday: z.number().int().min(0).max(6), time: z.string().regex(/^\d{2}:\d{2}$/), scope: z.enum(["folder", "project"]).default("folder"), instruction: z.string().max(500) })).default([]),
  connectors: z.array(z.string()).default([]),
});

export type PackAgent = z.infer<typeof AgentSchema>;
export interface Pack extends z.infer<typeof PackSchema> {
  /** 마크다운 본문: 역할, 말투, 판단 기준, 용어 */
  persona: string;
  file: string;
}
export interface PackError {
  file: string;
  message: string;
}

/** `---` 로 둘러싼 YAML 머리말과 마크다운 본문으로 된 팩 한 개를 읽는다. 잘못되면 이유를 돌려준다. */
export function parsePack(text: string, file = ""): { ok: true; pack: Pack } | { ok: false; message: string } {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { ok: false, message: "맨 앞에 --- 로 둘러싼 머리말(YAML)이 없다" };
  let raw: unknown;
  try {
    raw = parseYaml(m[1] as string);
  } catch (e) {
    return { ok: false, message: `머리말을 읽지 못했다: ${(e as Error).message.split("\n")[0]}` };
  }
  const r = PackSchema.safeParse(raw);
  if (!r.success) return { ok: false, message: r.error.issues.slice(0, 3).map((i) => `${i.path.join(".") || "(최상위)"}: ${i.message}`).join("; ") };
  const ids = new Set<string>();
  for (const a of r.data.agents) {
    if (ids.has(a.id)) return { ok: false, message: `에이전트 id 가 겹친다: ${a.id}` };
    ids.add(a.id);
  }
  return { ok: true, pack: { ...r.data, persona: (m[2] as string).trim(), file } };
}

/** 폴더들의 `*.pack.md` 를 읽는다. 뒤에 오는 폴더가 같은 id 를 덮어쓴다(사용자 팩이 기본 팩을 바꿀 수 있다). 잘못된 팩은 건너뛰고 오류로 알린다. */
export function loadPacks(dirs: string[]): { packs: Pack[]; errors: PackError[] } {
  const byId = new Map<string, Pack>();
  const errors: PackError[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const n of readdirSync(dir).filter((x) => /\.pack\.md$/i.test(x)).sort()) {
      const file = join(dir, n);
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch (e) {
        errors.push({ file, message: `읽지 못했다: ${(e as Error).message}` });
        continue;
      }
      const r = parsePack(text, file);
      if (r.ok) byId.set(r.pack.id, r.pack);
      else errors.push({ file, message: r.message });
    }
  }
  return { packs: [...byId.values()], errors };
}
