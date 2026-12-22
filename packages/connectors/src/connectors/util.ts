export const daysAgoIso = (now: Date, d: number) => new Date(now.getTime() - d * 86_400_000).toISOString();
/** 쪽 수 상한에 걸려 다 받지 못한 목록이 있으면, 그 목록에서 마지막으로 받은 시각까지만 위치를 옮긴다(나머지를 다음에 이어 받도록) */
export const capCursor = (newest: string | null, truncatedAt: string | null): string | null => (truncatedAt !== null && (newest === null || truncatedAt < newest) ? truncatedAt : newest);
export const maxIso = (a: string | null, b: string) => (a === null || b > a ? b : a);
export const strip = (s: string | null | undefined, n = 4000) => (s ?? "").replace(/\r/g, "").slice(0, n);
export const basic = (user: string, pass: string) => "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
export const trimUrl = (u: string) => u.replace(/\/+$/, "");

/** Atlassian Document Format(JSON)에서 글만 뽑는다 */
export function adfText(node: unknown): string {
  if (!node || typeof node !== "object") return typeof node === "string" ? node : "";
  const n = node as { type?: string; text?: string; content?: unknown[] };
  const inner = (n.content ?? []).map(adfText).join("");
  if (n.type === "text") return n.text ?? "";
  if (["paragraph", "heading", "listItem", "codeBlock", "blockquote"].includes(n.type ?? "")) return inner + "\n";
  return inner;
}
