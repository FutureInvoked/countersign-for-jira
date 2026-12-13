/**
 * Review 2026-11-10: who may read the queue and decide (F-04), concurrent approvals (F-15),
 * and the queue view's round trips (F-13).
 */
import { describe, expect, it } from "vitest";
import type { Permission } from "../../src/adapters/ports";
import { FakeJira } from "../../src/adapters/fake-jira";
import { InMemoryRepo } from "../../src/adapters/in-memory-repo";
import { makeHandlers } from "../../src/app/handlers";
import { Countersign } from "../../src/app/service";
import { SHIP_PERMISSIONS, SHIP_USERS } from "../../src/fixtures/ship";

const { mira, alex, sam, viewer } = SHIP_USERS;
const stranger = { accountId: "acc-no-project-access" }; // not in the permission table: no permission at all
const pat = { accountId: "acc-pat" };
const as = (u: { accountId: string }) => ({ principal: { accountId: u.accountId } });
const ui = (u: { accountId: string }) => ({ accountId: u.accountId });

/** FakeJira ignores the scope; this one denies everything on `hidden` projects to `blind` accounts. */
function setup(opts: { hidden?: { project: string; blind: string[] } } = {}) {
  const permissions: Record<string, Permission[]> = { ...structuredClone(SHIP_PERMISSIONS), [pat.accountId]: ["BROWSE_PROJECTS", "ADMINISTER_PROJECTS"] };
  const jira = new FakeJira({ permissions });
  const calls: Array<{ accountId: string; scope: unknown }> = [];
  const base = jira.userPermissions.bind(jira);
  jira.userPermissions = async (accountId, scope, perms) => {
    calls.push({ accountId, scope });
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
  return { jira, repo, svc, h, queued, calls };
}

/** A copy of an existing proposal, moved to another project (fixtures only have SHIP issues). */
async function copyTo(repo: InMemoryRepo, id: string, newId: string, projectKey: string) {
  const p = (await repo.getProposal(id))!;
  await repo.insertProposal({ ...structuredClone(p), id: newId, projectKey, draft: { ...p.draft, projectKey } });
}

describe("F-04 the queue shows only proposals in projects the viewer can browse", () => {
  it("F-04: a user with no Jira permission sees nothing (no reason, diff or comment text)", async () => {
    const { h } = setup();
    await h.actions.proposeComment({ issueKey: "SHIP-14", body: "Customer ACME is affected, see contract", reason: "confidential context" }, as(mira));
    await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done", reason: "verified in QA" }, as(mira));
    const rows = (await h.resolvers.queue!({ payload: {}, context: ui(stranger) })) as unknown[];
    expect(rows).toEqual([]);
    expect(JSON.stringify(rows)).not.toContain("ACME");
  });

  it("F-04: an empty actor sees nothing and no Jira call is made", async () => {
    const { h, svc, calls } = setup();
    await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    calls.length = 0;
    expect(await svc.queueView("", {})).toEqual([]);
    expect((await h.resolvers.queue!({ payload: {}, context: undefined })) as unknown[]).toEqual([]);
    expect(calls).toEqual([]);
  });

  it("F-04: proposals are filtered per project; permission is checked once per project, not per proposal", async () => {
    const { h, repo, svc, calls } = setup({ hidden: { project: "OPS", blind: [viewer.accountId] } });
    const a = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    await h.actions.proposeComment({ issueKey: "SHIP-14", body: "one" }, as(mira));
    await h.actions.proposeComment({ issueKey: "SHIP-1", body: "two" }, as(mira));
    await copyTo(repo, a.proposal!.id, "CS-OPS-1", "OPS");
    await copyTo(repo, a.proposal!.id, "CS-OPS-2", "OPS");

    calls.length = 0;
    const asViewer = await svc.queueView(viewer.accountId, {});
    expect(asViewer.map((r) => r.projectKey).sort()).toEqual(["SHIP", "SHIP", "SHIP"]);
    expect(calls).toHaveLength(2); // SHIP and OPS, once each
    expect(new Set(calls.map((c) => JSON.stringify(c.scope)))).toEqual(new Set([JSON.stringify({ projectKey: "SHIP" }), JSON.stringify({ projectKey: "OPS" })]));

    const asAlex = await svc.queueView(alex.accountId, {});
    expect(asAlex).toHaveLength(5);
  });

  it("F-04: the consent error from the permission check reaches Forge (not an empty queue)", async () => {
    const { h, jira } = setup();
    await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    jira.userPermissions = async () => { throw Object.assign(new Error("Authentication Required"), { name: "NEEDS_AUTHENTICATION_ERR" }); };
    await expect(h.resolvers.queue!({ payload: {}, context: ui(alex) })).rejects.toMatchObject({ name: "NEEDS_AUTHENTICATION_ERR" });
  });

  it("F-04/F-13: rows keep their order and content when built 5 at a time", async () => {
    const { h, svc, repo } = setup();
    const ids: string[] = [];
    for (const k of ["SHIP-21", "SHIP-22", "SHIP-23", "SHIP-24", "SHIP-25", "SHIP-26", "SHIP-27"]) {
      ids.push((await h.actions.proposeTransition({ issueKeys: k, toStatus: "In Progress" }, as(mira))).proposal!.id);
    }
    await svc.decide(alex.accountId, ids[0]!, "approve");
    const expected = await repo.listProposals({ limit: 100 });
    const rows = await svc.queueView(sam.accountId, {});
    expect(rows.map((r) => r.id)).toEqual(expected.map((p) => p.id));
    const first = rows.find((r) => r.id === ids[0])!;
    expect(first.approvals.map((a) => a.approverAccountId)).toEqual([alex.accountId]);
    expect(first.approvalCount).toBe(1);
  });
});

describe("F-04 reject needs at least browse permission on the proposal's project", () => {
  it("F-04: a user with no Jira permission can't reject; the proposal stays pending and nothing is ledgered", async () => {
    const { h, repo } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    const before = (await repo.ledger.all()).length;
    const res = (await h.resolvers.reject!({ payload: { proposalId: r.proposal!.id }, context: ui(stranger) })) as { ok: boolean; codes?: string[] };
    expect(res.ok).toBe(false);
    expect(res.codes).toEqual(["no_permission"]);
    expect((await repo.getProposal(r.proposal!.id))!.status).toBe("pending");
    expect(await repo.listApprovals(r.proposal!.id)).toEqual([]);
    expect((await repo.ledger.all()).length).toBe(before);
  });

  it("F-04: browse is checked on the proposal's own project", async () => {
    const { h, repo, svc } = setup({ hidden: { project: "OPS", blind: [viewer.accountId] } });
    const a = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    await copyTo(repo, a.proposal!.id, "CS-OPS-1", "OPS");
    expect((await svc.decide(viewer.accountId, "CS-OPS-1", "reject")).ok).toBe(false);
    expect((await repo.getProposal("CS-OPS-1"))!.status).toBe("pending");
  });

  it("F-04: someone who can browse the project may still reject (no stronger permission needed)", async () => {
    const { h, repo } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    const res = (await h.resolvers.reject!({ payload: { proposalId: r.proposal!.id }, context: ui(viewer) })) as { ok: boolean };
    expect(res.ok).toBe(true);
    expect((await repo.getProposal(r.proposal!.id))!.status).toBe("rejected");
  });

  it("F-04: the consent error from the reject check reaches Forge", async () => {
    const { h, jira } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    jira.userPermissions = async () => { throw Object.assign(new Error("Authentication Required"), { name: "NEEDS_AUTHENTICATION_ERR" }); };
    await expect(h.resolvers.reject!({ payload: { proposalId: r.proposal!.id }, context: ui(alex) })).rejects.toMatchObject({ name: "NEEDS_AUTHENTICATION_ERR" });
  });
});

describe("F-15 two approvers at the same moment", () => {
  async function twoApproverProposal() {
    const s = setup();
    const r = await s.h.actions.proposeReleaseVersion({ project: "SHIP", version: "2.5", reason: "go" }, as(sam));
    expect(r.proposal!.approvalsNeeded).toBe(2);
    return { ...s, id: r.proposal!.id };
  }

  it("F-15: the second approval landing between the read and the write still moves it to approved and queues it once", async () => {
    const { svc, repo, queued, id } = await twoApproverProposal();
    const real = repo.listApprovals.bind(repo);
    let first = true;
    repo.listApprovals = async (pid) => {
      const snapshot = await real(pid);
      if (first) {
        first = false;
        await svc.decide(pat.accountId, id, "approve"); // the other approver lands between this read and this write
      }
      return snapshot;
    };
    const res = await svc.decide(alex.accountId, id, "approve");
    repo.listApprovals = real;
    expect(res.ok).toBe(true);
    expect(res.message).toMatch(/queued/);
    expect(await real(id)).toHaveLength(2);
    expect((await repo.getProposal(id))!.status).toBe("queued");
    expect(queued).toEqual([id]);
    const events = (await repo.ledger.all()).filter((e) => e.proposalId === id).map((e) => e.event);
    expect(events).toEqual(["proposed", "approved", "approved", "queued"]);
  });

  it("F-15: both approvers recompute 2 of 2 at once; one moves it, neither double-queues or double-ledgers", async () => {
    const { svc, repo, queued, id } = await twoApproverProposal();
    // Both inserts land before either re-read: hold each decide() right after its insert until both have inserted.
    const realInsert = repo.insertApproval.bind(repo);
    let inserted = 0;
    let release!: () => void;
    const bothIn = new Promise<void>((r) => (release = r));
    repo.insertApproval = async (a) => {
      await realInsert(a);
      if (++inserted === 2) release();
      await bothIn;
    };
    const [a, b] = await Promise.all([svc.decide(alex.accountId, id, "approve"), svc.decide(pat.accountId, id, "approve")]);
    repo.insertApproval = realInsert;
    expect([a.ok, b.ok]).toEqual([true, true]);
    expect((await repo.getProposal(id))!.status).toBe("queued");
    expect(queued).toEqual([id]);
    const events = (await repo.ledger.all()).filter((e) => e.proposalId === id).map((e) => e.event);
    expect(events.filter((e) => e === "approved")).toHaveLength(2);
    expect(events.filter((e) => e === "queued")).toHaveLength(1);
  });

  it("F-15: a reject that lands between an approver's read and write leaves it rejected, not approved", async () => {
    const { svc, repo, queued, id } = await twoApproverProposal();
    // Single-approver case would be decided by the CAS already; use the two-approver one with alex already approved.
    await svc.decide(alex.accountId, id, "approve");
    const real = repo.listApprovals.bind(repo);
    let first = true;
    repo.listApprovals = async (pid) => {
      const snapshot = await real(pid);
      if (first) {
        first = false;
        await svc.decide(viewer.accountId, id, "reject");
      }
      return snapshot;
    };
    // pat reads 1 of 2, then the reject lands (pending → rejected), then pat's insert: decide must not report approved.
    const res = await svc.decide(pat.accountId, id, "approve");
    repo.listApprovals = real;
    expect((await repo.getProposal(id))!.status).toBe("rejected");
    expect(res.status ?? "rejected").not.toBe("queued");
    expect(queued).toEqual([]);
  });
});
