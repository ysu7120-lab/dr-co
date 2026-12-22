import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export interface AuditEntry {
  seq: number;
  at: string;
  tool: string;
  /** 두뇌가 보낸 인자 그대로 */
  args: unknown;
  decision: "allow" | "deny" | "error";
  /** 거부·오류 사유 (AI 에게 돌려준 것과 같은 범주) */
  reason?: string;
  /** 허락된 경우의 실제 경로 */
  path?: string;
  /** 두뇌에게 돌려준 글자 수 */
  bytesOut: number;
  /** 가려진 비밀의 수 */
  redactions: number;
}

export interface OutboundEntry {
  seq: number;
  at: string;
  tool: string;
  /** AI 에게 실제로 보낸 내용 전부 */
  text: string;
}

/**
 * 감사 로그와 "AI 에게 보낸 내용" 기록. 도구 호출 한 번이 두 파일에 정확히 한 줄씩 남는다.
 * 폴더를 주면 파일(JSON Lines)에도 쓰고, 안 주면 메모리에만 둔다.
 */
export class AuditLog {
  private seq = 0;
  private readonly audit: AuditEntry[] = [];
  private readonly out: OutboundEntry[] = [];

  /**
   * @param dir 주면 파일(JSON Lines)에도 쓴다
   * @param keep 메모리에 남겨 둘 최근 기록 수. 앱처럼 오래 도는 곳은 한도를 준다(파일에는 전부 남는다). 기본은 제한 없음(시험용).
   */
  constructor(private readonly dir?: string, private readonly keep = Infinity) {
    if (dir) mkdirSync(dir, { recursive: true });
  }

  /** 지금까지의 도구 호출 수(메모리에서 덜어 낸 것 포함) */
  get count(): number {
    return this.seq;
  }

  next(): number {
    return ++this.seq;
  }

  record(e: AuditEntry, text: string): void {
    this.audit.push(e);
    const o: OutboundEntry = { seq: e.seq, at: e.at, tool: e.tool, text };
    this.out.push(o);
    if (this.audit.length > this.keep) { this.audit.shift(); this.out.shift(); }
    if (this.dir) {
      appendFileSync(join(this.dir, "audit.jsonl"), JSON.stringify(e) + "\n");
      appendFileSync(join(this.dir, "outbound.jsonl"), JSON.stringify(o) + "\n");
    }
  }

  entries(): readonly AuditEntry[] {
    return this.audit;
  }

  outbound(): readonly OutboundEntry[] {
    return this.out;
  }

  /** 지금까지 AI 에게 보낸 내용 전체를 한 문자열로 */
  allOutboundText(): string {
    return this.out.map((o) => o.text).join("\n");
  }
}
