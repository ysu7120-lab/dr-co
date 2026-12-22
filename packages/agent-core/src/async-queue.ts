/** 비동기 생산자(알림)와 소비자(제너레이터)를 잇는 단순한 큐. */
export class AsyncQueue<T> {
  private items: T[] = [];
  private waiter: ((v: void) => void) | null = null;
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    this.items.push(item);
    this.wake();
  }

  close(): void {
    this.closed = true;
    this.wake();
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
  }

  async *drain(): AsyncGenerator<T, void> {
    for (;;) {
      while (this.items.length > 0) yield this.items.shift() as T;
      if (this.closed) return;
      await new Promise<void>((r) => (this.waiter = r));
    }
  }
}
