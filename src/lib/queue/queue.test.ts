/// <reference types="bun" />
import { expect, test } from "bun:test";
import { MAX_CONCURRENCY, Queue, normalizeConcurrency } from "./queue";
import { withGenerationLock } from "./generationLock";

test("contending tabs wait to observe the owner but never to submit another job", async () => {
  const original = Object.getOwnPropertyDescriptor(navigator, "locks");
  const owner = Promise.withResolvers<void>();
  const observed: string[] = [];
  const held = new Set<string>();
  const locks = {
    async request(
      name: string,
      options: LockOptions,
      run: (lock: object | null) => Promise<boolean>
    ) {
      if (held.has(name)) {
        if (options.ifAvailable) return run(null);
        await owner.promise;
      }
      held.add(name);
      try {
        return await run({ name });
      } finally {
        held.delete(name);
      }
    }
  };
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: locks
  });
  try {
    const first = withGenerationLock("one", "submit", () => owner.promise);
    const observe = withGenerationLock("one", "observe", async () => {
      observed.push("finished");
    });
    const duplicate = await withGenerationLock("one", "submit", async () => {
      observed.push("duplicate");
    });
    const second = await withGenerationLock("two", "submit", async () => {
      observed.push("other sketch");
    });
    expect(duplicate).toBe(false);
    expect(second).toBe(true);
    expect(observed).toEqual(["other sketch"]);
    owner.resolve();
    await Promise.all([first, observe]);
    expect(observed).toEqual(["other sketch", "finished"]);
  } finally {
    owner.resolve();
    if (original) Object.defineProperty(navigator, "locks", original);
    else Reflect.deleteProperty(navigator, "locks");
  }
});

test("invalid stored or typed limits never block the queue or exceed the UI maximum", () => {
  for (const limit of [0, -1, NaN, Infinity]) {
    expect(normalizeConcurrency(limit)).toBe(1);
  }
  expect(new Queue(2.5).concurrency).toBe(2);
  const queue = new Queue(99);
  expect(queue.concurrency).toBe(MAX_CONCURRENCY);
  queue.concurrency = NaN;
  expect(queue.concurrency).toBe(1);
});

test("raising and lowering concurrency preserves FIFO order and the running jobs", async () => {
  const queue = new Queue(1);
  const started: number[] = [];
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
  const jobs = gates.map((gate, index) =>
    queue.enqueue({
      id: String(index),
      run() {
        started.push(index);
        return gate.promise;
      }
    })
  );
  expect(started).toEqual([0]);
  queue.concurrency = 2;
  expect(started).toEqual([0, 1]);
  queue.concurrency = 1;
  gates[0]!.resolve();
  await jobs[0];
  expect(queue.runningCount).toBe(1);
  expect(queue.pendingCount).toBe(1);
  gates[1]!.resolve();
  await jobs[1];
  expect(started).toEqual([0, 1, 2]);
  gates[2]!.resolve();
  await Promise.all(jobs);
  expect(queue.runningCount).toBe(0);
});

test("trash cancels active work and removes pending requests without dispatching them", async () => {
  const queue = new Queue(1);
  const running = queue.enqueue({
    id: "running",
    run: (signal) =>
      new Promise((resolve) =>
        signal.addEventListener("abort", () => resolve())
      )
  });
  const pending = queue.enqueue({
    id: "pending",
    run() {
      throw new Error("must not run");
    }
  });
  queue.cancel("pending");
  await pending;
  expect(queue.pendingCount).toBe(0);
  queue.cancel("running");
  await running;
  expect(queue.runningCount).toBe(0);
});

test("duplicates, synchronous failures, and rejected jobs do not strand the next job", async () => {
  const queue = new Queue(1);
  const gate = Promise.withResolvers<void>();
  const first = queue.enqueue({ id: "first", run: () => gate.promise });
  await expect(
    queue.enqueue({ id: "first", run: async () => {} })
  ).rejects.toThrow("already queued");
  const sync = queue.enqueue({
    id: "second",
    run() {
      throw new Error("sync");
    }
  });
  const asyncFailure = queue.enqueue({
    id: "third",
    run: async () => {
      throw new Error("async");
    }
  });
  const last = queue.enqueue({ id: "last", run: async () => {} });
  gate.resolve();
  const results = await Promise.allSettled([first, sync, asyncFailure, last]);
  expect(results.map((result) => result.status)).toEqual([
    "fulfilled",
    "rejected",
    "rejected",
    "fulfilled"
  ]);
  expect(queue.runningCount).toBe(0);
  expect(queue.pendingCount).toBe(0);
});
