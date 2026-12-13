/**
 * Q3 finding: proposing 25 issues made ~100 sequential Jira calls inside a Rovo action
 * (25 s limit). With ~200 ms per call on the site that is ~20 s. Propose must read each
 * issue once and run its reads in parallel, at most 5 at a time.
 */
import { describe, expect, it } from "vitest";
import { FakeJira } from "../../src/adapters/fake-jira";
import { InMemoryRepo } from "../../src/adapters/in-memory-repo";
import type { JiraClient } from "../../src/adapters/ports";
import { makeHandlers } from "../../src/app/handlers";
import { Countersign } from "../../src/app/service";
import { pool } from "../../src/app/pool";
import { SHIP_USERS, shipIssues } from "../../src/fixtures/ship";

const LATENCY = 20;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function slow(inner: FakeJira) {
  const stats = { calls: 0, inFlight: 0, maxInFlight: 0, issueReads: new Map<string, number>() };
  const wrap = <A extends unknown[], R>(fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    stats.calls++;
    stats.inFlight++;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
    try {
      await sleep(LATENCY);
      return await fn(...a);
    } finally {
      stats.inFlight--;
    }
  };
  const jira: JiraClient = {
    getIssue: wrap(async (k: string) => {
      stats.issueReads.set(k, (stats.issueReads.get(k) ?? 0) + 1);
      return inner.getIssue(k);
    }),
    searchByFixVersion: wrap(inner.searchByFixVersion.bind(inner)),
    listVersions: wrap(inner.listVersions.bind(inner)),
    getTransitions: wrap(inner.getTransitions.bind(inner)),
    getComment: wrap(inner.getComment.bind(inner)),
    userPermissions: wrap((a: string, s: { issueKey: string } | { projectKey: string }, p: readonly never[]) => inner.userPermissions(a, s, p)),
    send: wrap(inner.send.bind(inner)),
  };
  return { jira, stats };
}

function setup(n: number) {
  const resolved = shipIssues().find((i) => i.key === "SHIP-3")!;
  const issues = Array.from({ length: n }, (_, k) => ({ ...structuredClone(resolved), key: `SHIP-${101 + k}`, id: String(50000 + k) }));
  const fake = new FakeJira({ issues });
  const { jira, stats } = slow(fake);
  const repo = new InMemoryRepo();
  let t = new Date("2026-12-01T12:00:00Z").getTime();
  const svc = new Countersign({ jira, repo, now: () => new Date((t += 1000)), enqueue: async () => {} });
  return { h: makeHandlers(() => svc), stats, keys: issues.map((i) => i.key), fake };
}

describe("pool()", () => {
  it("keeps result order and never runs more than n at once", async () => {
    let live = 0;
    let peak = 0;
    const out = await pool([5, 1, 4, 2, 3, 0], 2, async (x) => {
      live++;
      peak = Math.max(peak, live);
      await sleep(x * 3);
      live--;
      return x * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30, 0]);
    expect(peak).toBe(2);
  });
  it("rejects if any task rejects", async () => {
    await expect(pool([1, 2, 3], 2, async (x) => { if (x === 2) throw new Error("no"); return x; })).rejects.toThrow("no");
  });
});

describe("propose is fast enough for a Rovo action at the 25-issue cap", () => {
  it("reads each issue once, runs at most 5 calls at a time, and finishes far below the sequential time", async () => {
    const { h, stats, keys } = setup(25);
    const t0 = performance.now();
    const r = await h.actions.proposeTransition({ issueKeys: keys.join(","), toStatus: "Done" }, { principal: { accountId: SHIP_USERS.mira.accountId } });
    const ms = performance.now() - t0;
    expect(r.proposal).toMatchObject({ status: "pending" });
    expect([...stats.issueReads.values()].every((n) => n === 1)).toBe(true);
    expect(stats.issueReads.size).toBe(25);
    expect(stats.maxInFlight).toBeLessThanOrEqual(5);
    expect(stats.calls).toBeLessThanOrEqual(76);
    // sequential would be ≥ 75 calls × 20 ms = 1.5 s; 5-wide is ≈ 0.3 s
    expect(ms).toBeLessThan(900);
  });

  it("still refuses when the requester lacks permission on any one issue (fails closed)", async () => {
    const { h, keys, fake } = setup(25);
    const orig = fake.userPermissions.bind(fake);
    fake.userPermissions = async (acc, scope, perms) => ("issueKey" in scope && scope.issueKey === keys[17] ? Object.fromEntries(perms.map((p) => [p, false])) as never : orig(acc, scope, perms));
    const r = await h.actions.proposeTransition({ issueKeys: keys.join(","), toStatus: "Done" }, { principal: { accountId: SHIP_USERS.mira.accountId } });
    expect(r.violations?.[0]).toMatchObject({ code: "no_permission" });
    expect(r.message).toContain(keys[17]);
  });

  it("execution does not use the propose cache: drift checks still read fresh", async () => {
    const { h, keys, fake, stats } = setup(3);
    const p = await h.actions.proposeTransition({ issueKeys: keys.join(","), toStatus: "Done" }, { principal: { accountId: SHIP_USERS.mira.accountId } });
    await h.resolvers.approve!({ payload: { proposalId: p.proposal!.id }, context: { accountId: SHIP_USERS.alex.accountId } });
    fake.touch(keys[1]!, { status: { name: "Closed", category: "done" } });
    expect(await h.consumer({ body: { proposalId: p.proposal!.id } })).toMatchObject({ outcome: "stale" });
    expect(stats.issueReads.get(keys[1]!)).toBeGreaterThanOrEqual(2);
  });
});

describe("over-cap proposals are refused before any Jira call", () => {
  it("1000 keys → cap_issues, zero Jira calls, ledgered as policy_blocked", async () => {
    const { h, stats } = setup(1);
    const keys = Array.from({ length: 1000 }, (_, i) => `SHIP-${i + 1}`).join(",");
    const t0 = performance.now();
    const r = await h.actions.proposeTransition({ issueKeys: keys, toStatus: "Done" }, { principal: { accountId: SHIP_USERS.mira.accountId } });
    expect(performance.now() - t0).toBeLessThan(200);
    expect(r.message).toMatch(/blocked by policy/i);
    expect(r.message).toMatch(/Nothing changed/);
    expect(r.violations?.map((v) => v.code)).toEqual(["cap_issues"]);
    expect(stats.calls).toBe(0);
  });
});
