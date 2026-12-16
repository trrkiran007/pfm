/**
 * I7 slice 5 fix (R32 M2): a bounded in-process executor for work that runs after a commit and must not hold the response (the
 * email OTP send). `submit` returns at once; at most `concurrency` tasks run together and at most `maxQueued` wait. A task's
 * failure, or a submission over the queue bound, goes to `onError` with a short code (counted; never the task's data).
 */
export type BackgroundErrorCode = 'task_failed' | 'queue_full';

export interface BackgroundTasks {
  submit(task: () => Promise<void>): void;
}

export class BoundedExecutor implements BackgroundTasks {
  private running = 0;
  private readonly queue: (() => Promise<void>)[] = [];
  private readonly waiters: (() => void)[] = [];

  constructor(
    private readonly o: {
      readonly concurrency: number;
      readonly maxQueued: number;
      readonly onError: (code: BackgroundErrorCode) => void;
    },
  ) {}

  submit(task: () => Promise<void>): void {
    if (this.running < this.o.concurrency) this.start(task);
    else if (this.queue.length < this.o.maxQueued) this.queue.push(task);
    else this.o.onError('queue_full');
  }

  /** Resolves when nothing runs and nothing waits (tests and graceful shutdown). */
  idle(): Promise<void> {
    if (this.running === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  private start(task: () => Promise<void>): void {
    this.running += 1;
    let p: Promise<void>;
    try {
      p = task();
    } catch {
      p = Promise.reject(new Error('task threw'));
    }
    p.catch(() => this.o.onError('task_failed')).finally(() => {
      this.running -= 1;
      const next = this.queue.shift();
      if (next) this.start(next);
      else if (this.running === 0) for (const w of this.waiters.splice(0)) w();
    });
  }
}
