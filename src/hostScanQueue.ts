import type { CancellationToken } from 'vscode';

import type { HostRecord } from './types.js';

// Concurrent requests for the same record share a slot. A repointed SSH alias
// has a new record and waits for its own slot just like any other new target.
export class HostScanQueue {
  private readonly active = new Map<HostRecord, number>();
  private readonly waiting = new Map<HostRecord, Set<() => void>>();
  private limit = 1;

  public setLimit(limit: number): void {
    this.limit = limit;
    this.admitHosts();
  }

  public async run(record: HostRecord, scan: () => Promise<void>, token?: CancellationToken): Promise<void> {
    if (token?.isCancellationRequested || !await this.acquire(record, token)) return;
    try {
      await scan();
    } finally {
      const remaining = this.active.get(record)! - 1;
      if (remaining) {
        this.active.set(record, remaining);
      } else {
        this.active.delete(record);
        this.admitHosts();
      }
    }
  }

  private acquire(record: HostRecord, token?: CancellationToken): boolean | Promise<boolean> {
    const requests = this.active.get(record);
    if (requests !== undefined || this.active.size < this.limit) {
      this.active.set(record, (requests ?? 0) + 1);
      return true;
    }
    const waiting = this.waiting.get(record) ?? new Set<() => void>();
    this.waiting.set(record, waiting);
    return new Promise(resolve => {
      const admit = () => {
        cancellation?.dispose();
        resolve(true);
      };
      const cancellation = token?.onCancellationRequested(() => {
        waiting.delete(admit);
        if (!waiting.size) this.waiting.delete(record);
        cancellation?.dispose();
        resolve(false);
      });
      waiting.add(admit);
    });
  }

  private admitHosts(): void {
    for (const [record, requests] of this.waiting) {
      if (this.active.size >= this.limit) break;
      this.waiting.delete(record);
      this.active.set(record, requests.size);
      for (const admit of requests) admit();
    }
  }
}
