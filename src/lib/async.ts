/**
 * Runs `worker` over `items` with at most `concurrency` in flight. Results keep input order.
 * Items start in index order. When `shouldContinue` returns false, or any worker throws,
 * no new items are started; unstarted slots stay undefined. The first error is rethrown
 * after in-flight work settles.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  shouldContinue: () => boolean = () => true,
): Promise<(R | undefined)[]> {
  const results: (R | undefined)[] = new Array(items.length).fill(undefined);
  let next = 0;
  let failed = false;
  let firstError: unknown;
  const limit = Math.max(1, Math.min(concurrency, items.length));

  async function run(): Promise<void> {
    while (!failed && next < items.length && shouldContinue()) {
      const index = next++;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        if (!failed) firstError = error;
        failed = true;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, run));
  if (failed) throw firstError;
  return results;
}

/** A wall-clock budget for bounded ingestion. `now` is injectable for tests. */
export class Deadline {
  private readonly endsAt: number;

  constructor(
    budgetMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.endsAt = now() + budgetMs;
  }

  get expired(): boolean {
    return this.now() >= this.endsAt;
  }

  remainingMs(): number {
    return Math.max(0, this.endsAt - this.now());
  }
}

/** Rejects with `onTimeout()` if `promise` has not settled within `ms`. */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeout: () => Error,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(onTimeout()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Truncates to at most `max` UTF-16 units without splitting a surrogate pair. */
export function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return text.slice(0, end);
}
