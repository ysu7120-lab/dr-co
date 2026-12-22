import { z } from "zod";
import type { BrainTool } from "@drco/agent-core";
import type { AuditLog } from "@drco/workspace";
import type { ProposeContext, ProposeInput, WriteQueue } from "./engine.js";

export interface WriteToolContext {
  /** 제안만 할 수 있는 큐. 승인·실행은 이 도구에 닿지 않는다. */
  queue: WriteQueue;
  audit: AuditLog;
  /** 도구를 부를 때마다 쓸 요청 정보(대화 번호, 위임 범위 같은 것) */
  ctx: () => ProposeContext;
  /** 제안이 승인함에 올라가거나 거부됐을 때 */
  onResult?: (r: { input: ProposeInput; ok: boolean; id?: number; reason?: string }) => void;
}

const WAIT = "승인 대기 중. 사용자가 확인 카드를 누르기 전에는 아무것도 바뀌지 않았다. 바뀌었다고 말하지 말고 \"승인 대기 중\"이라고 알린다.";

/**
 * `file_write`, `file_edit`, `file_delete`, `file_move`. 이 도구들은 **제안**을 승인함에 올릴 뿐 파일을 바꾸지 않는다.
 * 어댑터 입장에서는 부작용이 없으므로 읽기 등급으로 준다. 실행은 사용자가 카드를 눌렀을 때 앱이 한다.
 */
export function createWriteTools(c: WriteToolContext): BrainTool[] {
  const run = async (tool: string, args: Record<string, unknown>, input: ProposeInput) => {
    const seq = c.audit.next();
    let r: ReturnType<WriteQueue["propose"]>;
    try {
      r = c.queue.propose(input, c.ctx());
    } catch (e) {
      // 잠긴 파일(다른 프로그램이 열어 둠) 같은 예외도 거부로 기록하고 돌려준다
      r = { ok: false, reason: "io_error", message: `파일을 읽지 못했다(${e instanceof Error ? (e as NodeJS.ErrnoException).code ?? "오류" : "오류"}). 다른 프로그램이 열어 두었을 수 있다` };
    }
    if (!r.ok && r.scope) c.queue.recordDenied(input, c.ctx(), r.message);
    const text = r.ok ? `${r.preview.title}\n${r.preview.lines.slice(0, 12).join("\n")}\n(요청 #${r.id}) ${WAIT}` : `거부됨: ${r.message}`;
    c.audit.record({ seq, at: new Date().toISOString(), tool, args, decision: r.ok ? "allow" : "deny", ...(r.ok ? {} : { reason: r.reason }), bytesOut: text.length, redactions: 0 }, text);
    c.onResult?.({ input, ok: r.ok, ...(r.ok ? { id: r.id } : { reason: r.reason }) });
    return { text, ...(r.ok ? {} : { isError: true }) };
  };
  const root = z.string().optional();
  return [
    {
      name: "file_write",
      description:
        "Propose creating a new text file or overwriting an existing one with the full new content, inside a folder the user granted read+write. Nothing is written until the user approves a confirmation card. `path` is absolute or relative to `root` (folder name). Do not use for secrets or binary files.",
      input: { path: z.string(), content: z.string(), root },
      access: "read",
      run: (a) => run("file_write", a, { kind: "write", path: String(a.path), content: a.content as string, root: a.root as string | undefined }),
    },
    {
      name: "file_edit",
      description: "Propose replacing one exact piece of text in an existing text file (`find` must occur exactly once). Needs the user's approval; nothing changes until then.",
      input: { path: z.string(), find: z.string(), replace: z.string(), root },
      access: "read",
      run: (a) => run("file_edit", a, { kind: "edit", path: String(a.path), find: a.find as string, replace: a.replace as string, root: a.root as string | undefined }),
    },
    {
      name: "file_delete",
      description: "Propose deleting a file (it is backed up first and can be restored). Needs the user's approval; nothing is deleted until then.",
      input: { path: z.string(), root },
      access: "read",
      run: (a) => run("file_delete", a, { kind: "delete", path: String(a.path), root: a.root as string | undefined }),
    },
    {
      name: "file_move",
      description: "Propose moving or renaming a file to a new path that does not exist yet (same drive, read+write folders). Needs the user's approval.",
      input: { path: z.string(), to: z.string(), root },
      access: "read",
      run: (a) => run("file_move", a, { kind: "move", path: String(a.path), to: String(a.to), root: a.root as string | undefined }),
    },
  ];
}
