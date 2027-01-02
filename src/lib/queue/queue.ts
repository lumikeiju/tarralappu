export const MAX_CONCURRENCY = 8;

export function normalizeConcurrency(value: number): number {
  return Number.isFinite(value)
    ? Math.min(MAX_CONCURRENCY, Math.max(1, Math.trunc(value)))
    : 1;
}

interface Job {
  id: string;
  run: (signal: AbortSignal) => Promise<void>;
}

interface Slot extends Job {
  controller: AbortController;
  resolve: () => void;
  reject: (error: unknown) => void;
}

export class Queue {
  #limit: number;
  #draining = false;
  #pending: Slot[] = [];
  #running = new Map<string, Slot>();

  constructor(limit: number) {
    this.#limit = normalizeConcurrency(limit);
  }

  get concurrency(): number {
    return this.#limit;
  }
  set concurrency(value: number) {
    this.#limit = normalizeConcurrency(value);
    this.#drain();
  }

  get pendingCount(): number {
    return this.#pending.length;
  }
  get runningCount(): number {
    return this.#running.size;
  }

  enqueue(job: Job): Promise<void> {
    if (
      this.#running.has(job.id) ||
      this.#pending.some((slot) => slot.id === job.id)
    )
      return Promise.reject(new Error("This sketch is already queued."));
    return new Promise((resolve, reject) => {
      this.#pending.push({
        ...job,
        controller: new AbortController(),
        resolve,
        reject
      });
      this.#drain();
    });
  }

  cancel(id: string): void {
    const index = this.#pending.findIndex((slot) => slot.id === id);
    if (index >= 0) {
      const [slot] = this.#pending.splice(index, 1);
      slot.resolve();
    } else {
      this.#running.get(id)?.controller.abort();
    }
  }

  #drain(): void {
    // A job can throw before its first await. Let this loop take the next
    // slot instead of recursively draining the entire queue on that stack.
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.#running.size < this.#limit && this.#pending.length > 0) {
        const slot = this.#pending.shift()!;
        this.#running.set(slot.id, slot);
        void this.#run(slot);
      }
    } finally {
      this.#draining = false;
    }
  }

  async #run(slot: Slot): Promise<void> {
    try {
      await slot.run(slot.controller.signal);
      slot.resolve();
    } catch (error) {
      slot.reject(error);
    } finally {
      this.#running.delete(slot.id);
      this.#drain();
    }
  }
}
