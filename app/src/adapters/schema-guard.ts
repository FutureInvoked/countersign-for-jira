/**
 * Run schema migrations once per runtime, before the first SQL statement.
 *
 * S1 finding (2026-11-09): after installing on the dev site the tables didn't exist; the
 * install/upgrade trigger → queue → migration consumer chain had not run (or not yet). Migrations
 * are idempotent (the runner records what it has applied), so running them lazily on first use is
 * safe and removes the dependency on that event. The trigger stays as a warm-up.
 */
import type { SqlLike } from "./forge-sql-repo";

/**
 * Run `fn` again when it fails. Production finding (2026-12-13): on a fresh install two invocations ran the
 * migrations at the same moment in separate runtimes; the loser failed on an index the winner had just
 * created, and the first screen showed that error. The runner skips what is already applied, so a second
 * run succeeds.
 */
export function retrying<T>(
  fn: () => Promise<T>,
  opts: { attempts: number; delayMs: number; sleep?: (ms: number) => Promise<void> },
): () => Promise<T> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  return async () => {
    let last: unknown;
    for (let i = 1; i <= opts.attempts; i++) {
      try {
        return await fn();
      } catch (e) {
        last = e;
        if (i < opts.attempts) await sleep(opts.delayMs);
      }
    }
    throw last;
  };
}

export function withSchema(sql: SqlLike, migrate: () => Promise<unknown>): SqlLike {
  let ready: Promise<unknown> | null = null;
  const ensure = () => {
    ready ??= migrate().catch((e) => {
      ready = null; // retry on the next statement
      throw e;
    });
    return ready;
  };
  return {
    prepare<T>(query: string) {
      const inner = sql.prepare<T>(query);
      return {
        bindParams(...args: unknown[]) {
          const bound = inner.bindParams(...args);
          return {
            async execute() {
              await ensure();
              return bound.execute();
            },
          };
        },
      };
    },
  };
}
