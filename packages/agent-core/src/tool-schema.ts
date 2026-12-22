import type { BrainTool } from "./brain.js";

/** BrainTool 의 zod 입력 모양을 JSON 스키마로 바꾼다(GPT·Gemini 어댑터가 함께 쓴다). 지원하는 것은 문자열·숫자·불리언·배열과 선택 항목이다. */
export function toJsonSchema(t: BrainTool): unknown {
  const props: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [k, v] of Object.entries(t.input)) {
    const s = zodToSimpleSchema(v);
    props[k] = s.schema;
    if (!s.optional) required.push(k);
  }
  return { type: "object", properties: props, ...(required.length ? { required } : {}), additionalProperties: false };
}

function zodToSimpleSchema(v: unknown): { schema: Record<string, unknown>; optional: boolean } {
  const def = (v as any)?._zod?.def ?? (v as any)?.def ?? {};
  const kind = String(def.type ?? "");
  if (kind === "optional") return { schema: zodToSimpleSchema(def.innerType).schema, optional: true };
  const description = (v as any)?.description;
  const base: Record<string, unknown> = description ? { description } : {};
  if (kind === "number") return { schema: { ...base, type: "number" }, optional: false };
  if (kind === "boolean") return { schema: { ...base, type: "boolean" }, optional: false };
  if (kind === "array") return { schema: { ...base, type: "array", items: zodToSimpleSchema(def.element).schema }, optional: false };
  return { schema: { ...base, type: "string" }, optional: false };
}
