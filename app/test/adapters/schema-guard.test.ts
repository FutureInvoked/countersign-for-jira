import { describe, expect, it } from "vitest";
import { retrying, withSchema } from "../../src/adapters/schema-guard";
import type { SqlLike } from "../../src/adapters/forge-sql-repo";

function fakeSql(log: string[]): SqlLike {
  return {
    prepare<T>(q: string) {
      return { bindParams: () => ({ execute: async () => { log.push(`sql:${q}`); return { rows: [] as T[] }; } }) };
    },
  };
}

describe("withSchema: run migrations once before the first SQL statement (S1 finding)", () => {
  it("runs the migration once, before any query, even with concurrent first queries", async () => {
    const log: string[] = [];
    let runs = 0;
    const sql = withSchema(fakeSql(log), async () => { runs++; log.push("migrate"); return ["v001"]; });
    await Promise.all([sql.prepare("SELECT 1").bindParams().execute(), sql.prepare("SELECT 2").bindParams().execute()]);
    await sql.prepare("SELECT 3").bindParams().execute();
    expect(runs).toBe(1);
    expect(log[0]).toBe("migrate");
    expect(log.filter((l) => l.startsWith("sql:"))).toHaveLength(3);
  });

  it("a failed migration is retried on the next query, and the query fails meanwhile", async () => {
    const log: string[] = [];
    let attempt = 0;
    const sql = withSchema(fakeSql(log), async () => { attempt++; if (attempt === 1) throw new Error("rate limited"); return []; });
    await expect(sql.prepare("SELECT 1").bindParams().execute()).rejects.toThrow("rate limited");
    await sql.prepare("SELECT 1").bindParams().execute();
    expect(attempt).toBe(2);
    expect(log).toEqual(["sql:SELECT 1"]);
  });
});

describe("retrying: a migration that loses a race is run again (production finding 2026-12-13)", () => {
  // On a fresh install two calls ran the migrations at once in separate runtimes; one failed with
  // "Failed to execute migration with name v002_proposal_idx_created" because the other had just created it.
  it("runs again after a failure and returns the later result, waiting between attempts", async () => {
    const waits: number[] = [];
    let attempt = 0;
    const run = retrying(async () => { attempt++; if (attempt < 3) throw new Error("Failed to execute migration"); return ["ok"]; }, { attempts: 5, delayMs: 1500, sleep: async (ms) => { waits.push(ms); } });
    await expect(run()).resolves.toEqual(["ok"]);
    expect(attempt).toBe(3);
    expect(waits).toEqual([1500, 1500]);
  });

  it("gives up after the last attempt with the last error, and does not wait after it", async () => {
    const waits: number[] = [];
    let attempt = 0;
    const run = retrying(async () => { attempt++; throw new Error(`boom ${attempt}`); }, { attempts: 3, delayMs: 10, sleep: async (ms) => { waits.push(ms); } });
    await expect(run()).rejects.toThrow("boom 3");
    expect(attempt).toBe(3);
    expect(waits).toHaveLength(2);
  });

  it("with withSchema: a first query survives a lost migration race", async () => {
    const log: string[] = [];
    let attempt = 0;
    const sql = withSchema(fakeSql(log), retrying(async () => { attempt++; if (attempt === 1) throw new Error("index exists"); return []; }, { attempts: 4, delayMs: 1, sleep: async () => {} }));
    await sql.prepare("SELECT 1").bindParams().execute();
    expect(attempt).toBe(2);
    expect(log).toEqual(["sql:SELECT 1"]);
  });
});

