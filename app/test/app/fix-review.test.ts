/**
 * Review of the review fixes (e100362..4475df0), findings R1-R6. Written by an independent reviewer as failing
 * tests against 4475df0; each now passes. Plus the replies a person gets after deciding (decisionMessage).
 */
import { describe, expect, it } from "vitest";
import type { Permission } from "../../src/adapters/ports";
import { FakeJira } from "../../src/adapters/fake-jira";
import { InMemoryRepo } from "../../src/adapters/in-memory-repo";
import { makeHandlers } from "../../src/app/handlers";
import { Countersign, decisionMessage, EXECUTION_LEASE_MS } from "../../src/app/service";
import { DEFAULT_POLICY, mergePolicy, normalisePolicy, type PolicyConfig } from "../../src/core/policy";
import { nextPolicyVersion } from "../../src/core/policy-history";
import { SHIP_PERMISSIONS, SHIP_USERS } from "../../src/fixtures/ship";

const { mira, alex, sam, viewer } = SHIP_USERS;
const as = (u: { accountId: string }) => ({ principal: { accountId: u.accountId } });
const ui = (u: { accountId: string }) => ({ accountId: u.accountId });

function setup(opts: { hidden?: { project: string; blind: string[] } } = {}) {
  const permissions: Record<string, Permission[]> = structuredClone(SHIP_PERMISSIONS);
  const jira = new FakeJira({ permissions });
  const base = jira.userPermissions.bind(jira);
  jira.userPermissions = async (accountId, scope, perms) => {
    const project = "projectKey" in scope ? scope.projectKey : scope.issueKey.split("-")[0];
    if (opts.hidden && project === opts.hidden.project && opts.hidden.blind.includes(accountId)) {
      return Object.fromEntries(perms.map((p) => [p, false])) as Record<Permission, boolean>;
    }
    return base(accountId, scope, perms);
  };
  const repo = new InMemoryRepo();
  let t = new Date("2026-12-01T12:00:00Z").getTime();
  const queued: string[] = [];
  const svc = new Countersign({ jira, repo, now: () => new Date((t += 1000)), enqueue: async (id) => void queued.push(id) });
  const h = makeHandlers(() => svc);
  const advance = (ms: number) => void (t += ms);
  const events = async (id: string) => (await repo.ledger.all()).filter((e) => e.proposalId === id).map((e) => e.event);
  return { jira, repo, svc, h, queued, advance, events };
}

describe("R1 decide(): a rejection that loses the race is stored and enforced but never ledgered", () => {
  it("approve (1 of 1) lands between the rejecter's read and insert", async () => {
    const s = setup();
    const r = await s.h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    const id = r.proposal!.id;
    const real = s.repo.listApprovals.bind(s.repo);
    let first = true;
    s.repo.listApprovals = async (pid) => {
      const snap = await real(pid);
      if (first) {
        first = false;
        await s.svc.decide(alex.accountId, id, "approve"); // approves + queues while sam is mid-decision
      }
      return snap;
    };
    const rej = await s.svc.decide(sam.accountId, id, "reject");
    s.repo.listApprovals = real;

    // what happened
    const approvals = await real(id);
    const ledger = await s.events(id);
    const exec = await s.svc.execute(id);
    const final = (await s.repo.getProposal(id))!.status;

    // invariant: every stored decision has a ledger entry, and a caller told "conflict, try again" left no trace
    const decisionsLedgered = ledger.filter((e) => e === "approved" || e === "rejected").length;
    expect(decisionsLedgered).toBe(approvals.length);
  });
});

describe("R2 rate cap at execution", () => {
  async function twoApproved(s: ReturnType<typeof setup>) {
    expect((await s.svc.savePolicy(alex.accountId, { maxExecutedPerAgentPerHour: 1 })).ok).toBe(true);
    const a = await s.h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    const b = await s.h.actions.proposeTransition({ issueKeys: "SHIP-9", toStatus: "Done" }, as(mira));
    expect([a.proposal!.status, b.proposal!.status]).toEqual(["pending", "pending"]);
    await s.svc.decide(alex.accountId, a.proposal!.id, "approve");
    await s.svc.decide(alex.accountId, b.proposal!.id, "approve");
    return [a.proposal!.id, b.proposal!.id] as const;
  }

  it("an approved proposal over the cap is deferred, not killed (blocked is terminal)", async () => {
    const s = setup();
    const [a, b] = await twoApproved(s);
    expect((await s.svc.execute(a)).outcome).toBe("executed");
    const rb = await s.svc.execute(b);
    const st = (await s.repo.getProposal(b))!.status;
    expect(st).not.toBe("blocked");
  });

  it("two queued runs at the same moment both pass a cap of 1", async () => {
    const s = setup();
    const [a, b] = await twoApproved(s);
    const [ra, rb] = await Promise.all([s.svc.execute(a), s.svc.execute(b)]);
    expect([ra.outcome, rb.outcome].filter((o) => o === "executed").length).toBeLessThanOrEqual(1);
  });
});

describe("R3 normalisePolicy changes a stored policy that was valid when saved", () => {
  it("maxIssuesPerProposal 200 (valid before the diff: 1..500) is read as 25, not clamped", () => {
    const stored = { ...structuredClone(DEFAULT_POLICY), maxIssuesPerProposal: 200, version: 4 } as PolicyConfig;
    expect(normalisePolicy(stored).maxIssuesPerProposal).toBe(100);
  });
  it("a projectsInScope list of 101 keys (valid before) becomes [] = every proposal out of scope", () => {
    const keys = Array.from({ length: 101 }, (_, i) => `P${i}`);
    const stored = { ...structuredClone(DEFAULT_POLICY), projectsInScope: keys, version: 4 } as PolicyConfig;
    expect(normalisePolicy(stored).projectsInScope).toEqual(keys);
  });
  it("saving an unrelated change persists the silently replaced value", () => {
    const stored = { ...structuredClone(DEFAULT_POLICY), maxIssuesPerProposal: 200, version: 4 } as PolicyConfig;
    const rec = nextPolicyVersion(stored, { ttlHours: 48 }, alex.accountId, new Date());
    expect(rec.policy.maxIssuesPerProposal).not.toBe(25);
  });
  it("sanity: old-style values pass the old bounds", () => {
    expect(() => mergePolicy({ maxIssuesPerProposal: 100 })).not.toThrow();
  });
});

describe("R4 takeover of a dead run skips every pre-run check", () => {
  it("transitions turned off (tier blocked) while the dead run waited: takeover still writes", async () => {
    const s = setup();
    const r = await s.h.actions.proposeTransition({ issueKeys: "SHIP-3, SHIP-9", toStatus: "Done" }, as(mira));
    const id = r.proposal!.id;
    await s.svc.decide(alex.accountId, id, "approve");
    const realFinish = s.repo.finishOp.bind(s.repo);
    let crashed = false;
    s.repo.finishOp = async (...a: Parameters<InMemoryRepo["finishOp"]>) => {
      if (!crashed) { crashed = true; throw new Error("SQL timeout"); }
      return realFinish(...a);
    };
    await expect(s.svc.execute(id)).rejects.toThrow("SQL timeout");
    expect((await s.svc.savePolicy(alex.accountId, { tiers: { transition: "blocked" } })).ok).toBe(true);
    s.advance(EXECUTION_LEASE_MS + 60_000);
    const take = await s.svc.execute(id);
    const writes = s.jira.writes.filter((w) => w.path.endsWith("/transitions")).length;
    expect(writes).toBe(1); // SHIP-9 must not be written under a policy that now blocks transitions
  });

  it("expired while the dead run waited: takeover still writes", async () => {
    const s = setup();
    const r = await s.h.actions.proposeTransition({ issueKeys: "SHIP-3, SHIP-9", toStatus: "Done" }, as(mira));
    const id = r.proposal!.id;
    await s.svc.decide(alex.accountId, id, "approve");
    const realFinish = s.repo.finishOp.bind(s.repo);
    let crashed = false;
    s.repo.finishOp = async (...a: Parameters<InMemoryRepo["finishOp"]>) => {
      if (!crashed) { crashed = true; throw new Error("SQL timeout"); }
      return realFinish(...a);
    };
    await expect(s.svc.execute(id)).rejects.toThrow("SQL timeout");
    s.advance(25 * 3_600_000);
    const take = await s.svc.execute(id);
    const writes = s.jira.writes.filter((w) => w.path.endsWith("/transitions")).length;
    expect(writes).toBe(1);
  });
});

describe("R5 queueView filters after LIMIT 100", () => {
  it("a viewer of SHIP sees nothing when the newest 100 proposals are in a project they can't browse", async () => {
    const s = setup({ hidden: { project: "OPS", blind: [viewer.accountId] } });
    const a = await s.h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    const p = (await s.repo.getProposal(a.proposal!.id))!;
    for (let i = 0; i < 100; i++) {
      await s.repo.insertProposal({ ...structuredClone(p), id: `CS-${1000 + i}`, createdAt: new Date(Date.parse(p.createdAt) + (i + 1) * 1000).toISOString(), projectKey: "OPS", draft: { ...p.draft, projectKey: "OPS" } });
    }
    const rows = await s.svc.queueView(viewer.accountId, {});
    expect(rows.map((r) => r.id)).toContain(p.id);
  });
});

describe("R6 verifyLedger reads the rows before the anchor", () => {
  it("an append landing between all() and anchor() reports an intact ledger as truncated", async () => {
    const s = setup();
    await s.h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    const realAll = s.repo.ledger.all;
    s.repo.ledger.all = async () => {
      const rows = await realAll();
      await s.svc.setKillSwitch(alex.accountId, true); // any concurrent append
      return rows;
    };
    const v = await s.svc.verifyLedger();
    s.repo.ledger.all = realAll;
    expect(v.ok).toBe(true);
  });
});

describe("R1 decisionMessage: the person who decided is told what happens now", () => {
  it("a reject that lost to an approval says it will be stopped, or that it came too late", () => {
    expect(decisionMessage("reject", "rejected")).toBe("Rejected. It will never run.");
    expect(decisionMessage("reject", "queued")).toMatch(/stopped before it runs/);
    expect(decisionMessage("reject", "executed")).toMatch(/too late/);
  });
  it("an approval reports pending, queued, rejected or no longer runnable", () => {
    expect(decisionMessage("approve", "pending")).toBe("Approved. It needs one more approver.");
    expect(decisionMessage("approve", "queued")).toBe("Approved and queued to run.");
    expect(decisionMessage("approve", "rejected")).toMatch(/never run/);
    expect(decisionMessage("approve", "expired")).toMatch(/can no longer run \(it is expired\)/);
  });
});
