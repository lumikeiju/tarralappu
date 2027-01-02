/**
 * Keep ownership from the first queued write through the final result. A
 * second tab can wait for the owner to finish, but a duplicate submission
 * must never wait in line and dispatch a second billable request.
 */
export async function withGenerationLock(
  sketchId: string,
  mode: "submit" | "observe",
  run: () => Promise<void>
): Promise<boolean> {
  const locks = globalThis.navigator?.locks;
  if (!locks) {
    await run();
    return true;
  }
  return locks.request(
    `tarralappu:generation:${sketchId}`,
    { ifAvailable: mode === "submit" },
    async (lock) => {
      if (!lock) return false;
      await run();
      return true;
    }
  );
}
