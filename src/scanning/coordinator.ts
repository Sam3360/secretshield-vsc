/**
 * Keeps overlapping scans from producing inconsistent results.
 *  - Starting a scan with a key that is already running cancels the older one.
 *  - Every scan gets an increasing sequence number; a result is applied to a file only if no scan that
 *    started later has already updated that file.
 */
export class ScanCoordinator {
  private seq = 0;
  private readonly running = new Map<string, { id: number; controller: AbortController }>();
  private readonly applied = new Map<string, number>();

  begin(key: string): { seq: number; signal: AbortSignal; finish(): void; controller: AbortController } {
    this.running.get(key)?.controller.abort();
    const controller = new AbortController();
    const id = ++this.seq;
    this.running.set(key, { id, controller });
    return {
      seq: id,
      signal: controller.signal,
      controller,
      finish: () => {
        if (this.running.get(key)?.id === id) {
          this.running.delete(key);
        }
      }
    };
  }

  get activeCount(): number {
    return this.running.size;
  }

  cancelAll(): number {
    const n = this.running.size;
    for (const r of this.running.values()) {
      r.controller.abort();
    }
    this.running.clear();
    return n;
  }

  /** True (and recorded) if `seq` is at least as new as the last result applied to `fileKey`. */
  claim(fileKey: string, seq: number): boolean {
    if ((this.applied.get(fileKey) ?? 0) > seq) {
      return false;
    }
    this.applied.set(fileKey, seq);
    return true;
  }

  forget(fileKey: string): void {
    this.applied.delete(fileKey);
  }
}

/** Limits how many SecretShield processes run at once, so scan-on-open cannot saturate the CPU. */
export class Semaphore {
  private waiting: Array<() => void> = [];
  private active = 0;
  constructor(private readonly max: number) {}

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          this.waiting = this.waiting.filter((w) => w !== go);
          reject(new Error('aborted'));
        };
        const go = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiting.push(go);
      });
    }
    this.active++;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.active--;
      this.waiting.shift()?.();
    };
  }
}
