/**
 * Bounds for background sweeps that call an outside service per row: a per-call timeout, so one
 * slow answer cannot stall a run, and a concurrency cap, so a backlog is not sent all at once.
 */

/** Thrown by withTimeout when the operation did not settle in time. */
export class OperationTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} did not answer within ${timeoutMs} ms`);
    this.name = 'OperationTimeoutError';
  }
}

/**
 * Settles with `operation`, or rejects with OperationTimeoutError after `timeoutMs`. The operation
 * itself is not cancelled (it may still finish later); its late result is ignored.
 */
export async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  label = 'Operation'
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new OperationTimeoutError(label, timeoutMs)), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Runs `worker` over `items` with at most `concurrency` in flight; results keep the input order.
 * A rejected worker rejects nothing else: its slot holds the rejection reason as `{ error }`.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<Array<{ value: R } | { error: Error }>> {
  const results = new Array<{ value: R } | { error: Error }>(items.length);
  let next = 0;
  const lanes = Math.max(1, Math.min(Math.floor(concurrency) || 1, items.length));
  const run = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = { value: await worker(items[index] as T, index) };
      } catch (error) {
        results[index] = { error: error instanceof Error ? error : new Error(String(error)) };
      }
    }
  };
  await Promise.all(Array.from({ length: lanes }, () => run()));
  return results;
}
