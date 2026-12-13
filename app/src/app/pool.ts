/** Runs fn over items with at most n in flight; results keep the input order. Rejects on the first failure. */
export async function pool<T, R>(items: readonly T[], n: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, n), items.length) }, worker));
  return out;
}

/** Jira calls Countersign runs at once inside one request (polite to Forge's rate limits). */
export const JIRA_PARALLEL = 5;
