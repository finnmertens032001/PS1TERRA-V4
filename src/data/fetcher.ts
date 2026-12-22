/**
 * Priority, concurrency-limited async fetch queue with retry & abort support.
 * Lower priority value = runs first (e.g. distance in meters from player).
 * ZERO Three.js imports.
 */

interface QueueItem<T> {
  key: string;
  priority: number;
  maxRetries: number;
  attempts: number;
  controller: AbortController;
  task: (signal: AbortSignal) => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

export class PriorityFetchQueue {
  private readonly concurrency: number;
  private readonly pending: Array<QueueItem<unknown>> = [];
  private readonly active = new Map<string, QueueItem<unknown>>();
  private readonly queuedMap = new Map<string, QueueItem<unknown>>();

  constructor(concurrency: number) {
    this.concurrency = Math.max(1, Math.round(concurrency));
  }

  enqueue<T>(
    key: string,
    priority: number,
    task: (signal: AbortSignal) => Promise<T>,
    maxRetries = 2,
  ): Promise<T> {
    const existing = this.queuedMap.get(key) ?? this.active.get(key);
    if (existing) {
      existing.priority = Math.min(existing.priority, priority);
      return new Promise<T>((resolve, reject) => {
        const origResolve = existing.resolve;
        const origReject = existing.reject;
        existing.resolve = (v: unknown) => {
          origResolve(v);
          resolve(v as T);
        };
        existing.reject = (e: unknown) => {
          origReject(e);
          reject(e);
        };
      });
    }

    return new Promise<T>((resolve, reject) => {
      const item: QueueItem<T> = {
        key,
        priority,
        maxRetries,
        attempts: 0,
        controller: new AbortController(),
        task,
        resolve,
        reject,
      };
      this.pending.push(item as QueueItem<unknown>);
      this.queuedMap.set(key, item as QueueItem<unknown>);
      this.drain();
    });
  }

  updatePriority(key: string, priority: number): void {
    const item = this.queuedMap.get(key);
    if (item) {
      item.priority = priority;
    }
  }

  cancel(key: string): void {
    const q = this.queuedMap.get(key);
    if (q) {
      this.queuedMap.delete(key);
      const idx = this.pending.indexOf(q);
      if (idx >= 0) this.pending.splice(idx, 1);
      q.controller.abort();
      q.reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const a = this.active.get(key);
    if (a) {
      a.controller.abort();
    }
  }

  clear(): void {
    while (this.pending.length > 0) {
      const item = this.pending.pop()!;
      this.queuedMap.delete(item.key);
      item.controller.abort();
      item.reject(new DOMException('Aborted', 'AbortError'));
    }
    for (const item of this.active.values()) {
      item.controller.abort();
    }
    this.active.clear();
  }

  get pendingCount(): number {
    return this.pending.length + this.active.size;
  }

  private drain(): void {
    while (this.active.size < this.concurrency && this.pending.length > 0) {
      // Nearest-chunk-first (lowest priority number)
      let bestIdx = 0;
      for (let i = 1; i < this.pending.length; i++) {
        if (this.pending[i].priority < this.pending[bestIdx].priority) {
          bestIdx = i;
        }
      }
      const item = this.pending.splice(bestIdx, 1)[0];
      this.queuedMap.delete(item.key);
      if (item.controller.signal.aborted) continue;

      this.active.set(item.key, item);
      this.runItem(item);
    }
  }

  private runItem(item: QueueItem<unknown>): void {
    item.attempts += 1;
    item
      .task(item.controller.signal)
      .then((res) => {
        this.active.delete(item.key);
        item.resolve(res);
        this.drain();
      })
      .catch((err) => {
        this.active.delete(item.key);
        if (item.controller.signal.aborted || item.attempts > item.maxRetries) {
          item.reject(err);
          this.drain();
          return;
        }
        const delayMs = 250 * Math.pow(2, item.attempts - 1);
        setTimeout(() => {
          if (item.controller.signal.aborted) {
            item.reject(err);
            return;
          }
          this.pending.push(item);
          this.queuedMap.set(item.key, item);
          this.drain();
        }, delayMs);
        this.drain();
      });
  }
}
