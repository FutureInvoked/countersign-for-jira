/**
 * Q3 stress on fakes: a 500-issue version through the readiness action, and a 25-issue
 * (the policy cap) transition proposed → approved → executed, on the SQL repo (sql.js).
 * Timings here are local CPU only; Jira round-trips are counted so the site time can be estimated.
 */
import { describe, expect, it } from "vitest";
import { ForgeSqlRepo } from "../../src/adapters/forge-sql-repo";
import { FakeJira } from "../../src/adapters/fake-jira";
import type { JiraIssue } from "../../src/adapters/ports";
import { makeHandlers } from "../../src/app/handlers";
import { Countersign } from "../../src/app/service";
import { readiness } from "../../src/core/evidence";
import { SHIP_USERS, shipIssues } from "../../src/fixtures/ship";
import { makeKvs, makeSqlJs, migrate } from "../support/sqljs-forge";

const { mira, alex } = SHIP_USERS;
const as = (u: { accountId: string }) => ({ principal: { accountId: u.accountId } });

function bigVersion(n: number): JiraIssue[] {
  const base = shipIssues().filter((i) => i.fixVersions.includes("2.4"));
  return Array.from({ length: n }, (_, k) => ({ ...structuredClone(base[k % base.length]!), key: `SHIP-${k + 1}`, id: String(40000 + k) }));
}

async function setup(issues: JiraIssue[]) {
  const sql = await makeSqlJs();
  await migrate(sql);
  const repo = new ForgeSqlRepo(sql, makeKvs());
  const jira = new FakeJira({ issues });
  let t = new Date("2026-12-01T12:00:00Z").getTime();
  const svc = new Countersign({ jira, repo, now: () => new Date((t += 1000)), enqueue: async () => {} });
  return { jira, repo, h: makeHandlers(() => svc) };
}

export const Q3: Record<string, number | string> = {};

describe("Q3 stress", () => {
  it("readiness on a 500-issue version: complete, under 5 MB, fast", async () => {
    const { h, jira } = await setup(bigVersion(500));
    const t0 = performance.now();
    const r = (await h.actions.getReleaseReadiness({ project: "SHIP", version: "2.4" }, as(mira))) as Record<string, any>;
    const ms = performance.now() - t0;
    const bytes = Buffer.byteLength(JSON.stringify(r));
    expect(r.counts?.total ?? r.issues?.length).toBe(500);
    expect(r.evidenceIds).toHaveLength(500);
    expect(bytes).toBeLessThan(5 * 1024 * 1024);
    expect(ms).toBeLessThan(2000);
    Object.assign(Q3, { readinessMs: Math.round(ms), readinessBytes: bytes, readinessJiraReads: jira.reads.length });
  });

  it("25-issue transition (the cap): proposed, approved, executed on all 25; ledger intact", async () => {
    const resolved = shipIssues().find((i) => i.key === "SHIP-3")!;
    const issues = Array.from({ length: 25 }, (_, k) => ({ ...structuredClone(resolved), key: `SHIP-${101 + k}`, id: String(50000 + k) }));
    const { h, jira, repo } = await setup(issues);
    const keys = issues.map((i) => i.key);
    const ev = readiness(issues, "2.4").evidenceIds.join(",");

    const permBefore = jira.permissionCalls;
    const t0 = performance.now();
    const p = await h.actions.proposeTransition({ issueKeys: keys.join(","), toStatus: "Done", reason: "QA passed", evidenceIds: ev }, as(mira));
    const t1 = performance.now();
    const proposeReads = jira.reads.length;
    const proposePerms = jira.permissionCalls - permBefore;
    expect(p.proposal).toMatchObject({ status: "pending" });
    const a = await h.resolvers.approve!({ payload: { proposalId: p.proposal!.id }, context: { accountId: alex.accountId } });
    expect(a).toMatchObject({ ok: true, status: "queued" });
    const readsBefore = jira.reads.length;
    const t2 = performance.now();
    const ex = await h.consumer({ body: { proposalId: p.proposal!.id } });
    const t3 = performance.now();

    expect(ex).toMatchObject({ outcome: "executed" });
    for (const k of keys) {
      expect((await jira.getIssue(k))!.status.name).toBe("Done");
      expect(jira.property(k, "countersign")).toMatchObject({ requester: mira.accountId, approvers: [alex.accountId] });
    }
    expect(await h.resolvers.verifyLedger!({ context: { accountId: mira.accountId } })).toMatchObject({ ok: true });
    expect(t3 - t2).toBeLessThan(3000);
    Object.assign(Q3, {
      proposeMs: Math.round(t1 - t0),
      proposeJiraReads: proposeReads,
      proposePermissionChecks: proposePerms,
      executeMs: Math.round(t3 - t2),
      executeJiraWrites: jira.writes.length,
      executeJiraReads: jira.reads.length - readsBefore,
      ledgerEntries: (await repo.ledger.all()).length,
    });
    if (process.env.Q3_REPORT) console.log("Q3", JSON.stringify(Q3));
  });
});
