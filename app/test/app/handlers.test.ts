import { describe, expect, it } from "vitest";
import { FakeJira } from "../../src/adapters/fake-jira";
import { InMemoryRepo } from "../../src/adapters/in-memory-repo";
import { makeHandlers } from "../../src/app/handlers";
import { Countersign } from "../../src/app/service";
import { readiness } from "../../src/core/evidence";
import { verifyChain } from "../../src/core/ledger";
import { SHIP_USERS, shipIssues } from "../../src/fixtures/ship";

const { mira, alex, sam, viewer } = SHIP_USERS;
const as = (u: { accountId: string }) => ({ principal: { accountId: u.accountId } });
const resolverCtx = (u: { accountId: string }) => ({ accountId: u.accountId });

function setup(start = new Date("2026-12-01T12:00:00Z")) {
  const jira = new FakeJira();
  const repo = new InMemoryRepo();
  let t = start.getTime();
  const queued: string[] = [];
  const svc = new Countersign({ jira, repo, now: () => new Date((t += 1000)), enqueue: async (id) => void queued.push(id) });
  const h = makeHandlers(() => svc);
  const ev = (keys: string[]) => readiness(shipIssues().filter((i) => keys.includes(i.key)), "2.4").evidenceIds.join(",");
  return { jira, repo, svc, h, queued, ev };
}

describe("A-19 identity comes from context, never from inputs", () => {
  it("ignores an accountId passed in the inputs", async () => {
    const { h, repo } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done", accountId: alex.accountId, requester: alex.accountId }, as(mira));
    const p = await repo.getProposal(r.proposal!.id);
    expect(p!.requesterAccountId).toBe(mira.accountId);
  });

  it("fails closed without a principal", async () => {
    const { h, repo } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, undefined);
    expect(r.message).toMatch(/no signed-in user/i);
    expect(await repo.listProposals()).toEqual([]);
  });
});

describe("A-20 propose never writes to Jira", () => {
  it("stores exactly one proposal and one ledger event and makes zero Jira writes", async () => {
    const { h, repo, jira, ev } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3, SHIP-9", toStatus: "Done", reason: "verified in QA", evidenceIds: ev(["SHIP-3", "SHIP-9"]) }, as(mira));
    expect(r.proposal).toMatchObject({ status: "pending", tier: "one", approvalsNeeded: 1 });
    expect(jira.writes).toEqual([]);
    expect(await repo.listProposals()).toHaveLength(1);
    const ledger = await repo.ledger.all();
    expect(ledger.map((e) => e.event)).toEqual(["proposed"]);
    expect((await repo.getProposal(r.proposal!.id))!.uncited).toBe(false);
  });
});

describe("A-21 no privilege escalation", () => {
  it("a requester without the permission is refused (nothing stored, ledgered as policy_blocked)", async () => {
    const { h, repo, jira } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(viewer));
    expect(r.violations?.[0]?.code).toBe("no_permission");
    expect(await repo.listProposals()).toEqual([]);
    expect((await repo.ledger.all()).map((e) => e.event)).toEqual(["policy_blocked"]);
    expect(jira.writes).toEqual([]);
  });

  it("releasing needs ADMINISTER_PROJECTS from the requester", async () => {
    const { h } = setup();
    const r = await h.actions.proposeReleaseVersion({ project: "SHIP", version: "2.4" }, as(mira));
    expect(r.violations?.[0]?.code).toBe("no_permission");
  });

  it("an approver without the permission is refused", async () => {
    const { h } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    const d = await h.resolvers.approve!({ payload: { proposalId: r.proposal!.id }, context: resolverCtx(viewer) });
    expect(d).toMatchObject({ ok: false, codes: ["no_permission"] });
  });
});

describe("A-22 resolvers re-check identity and permissions", () => {
  it("a forged approve carrying another user's id has no effect (requester can't self-approve)", async () => {
    const { h, repo } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    const d = await h.resolvers.approve!({ payload: { proposalId: r.proposal!.id, accountId: alex.accountId, approverAccountId: alex.accountId }, context: resolverCtx(mira) });
    expect(d).toMatchObject({ ok: false, codes: ["sod_requester"] });
    expect((await repo.getProposal(r.proposal!.id))!.status).toBe("pending");
    expect(await repo.listApprovals(r.proposal!.id)).toEqual([]);
  });

  it("admin-only resolvers refuse non-admins", async () => {
    const { h, repo } = setup();
    expect(await h.resolvers.setKillSwitch!({ payload: { on: true }, context: resolverCtx(sam) })).toMatchObject({ ok: false });
    expect((await repo.getKillSwitch()).on).toBe(false);
    expect(await h.resolvers.savePolicy!({ payload: { changes: { tiers: { comment: "one" } } }, context: resolverCtx(mira) })).toMatchObject({ ok: false });
    expect(await h.resolvers.exportLedger!({ context: resolverCtx(mira) })).toMatchObject({ ok: false });
    expect(await h.resolvers.setKillSwitch!({ payload: { on: true }, context: resolverCtx(alex) })).toMatchObject({ ok: true });
  });

  it("unsafe policy edits are refused even for admins", async () => {
    const { h } = setup();
    const r = await h.resolvers.savePolicy!({ payload: { changes: { tiers: { release_version: "auto" } } }, context: resolverCtx(alex) });
    expect(r).toMatchObject({ ok: false });
  });
});

describe("A-24 action replies", () => {
  it("are short, carry id/tier/status, and never claim a change happened when only proposed", async () => {
    const { h } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3, SHIP-9", toStatus: "Done" }, as(mira));
    expect(r.message).toMatchInlineSnapshot(`"Proposed CS-1 (status change on SHIP-3, SHIP-9). It needs 1 approval from someone other than the requester. Nothing has changed in Jira yet."`);
    expect(r.message.length).toBeLessThan(300);
    expect(r.message).not.toMatch(/\b(moved|transitioned|done:|updated|released)\b/i);
  });

  it("blocked proposals say so and why", async () => {
    const { h } = setup();
    const keys = Array.from({ length: 30 }, (_, i) => `SHIP-${i + 1}`).join(",");
    const r = await h.actions.proposeEditFields({ issueKeys: keys, field: "assignee", value: "acc-sam" }, as(mira));
    expect(r.message).toMatch(/blocked by policy/);
    expect(r.violations?.map((v) => v.code)).toContain("cap_issues");
  });

  it("readiness returns the evidence (and refuses people who can't browse)", async () => {
    const { h } = setup();
    const r = await h.actions.getReleaseReadiness({ project: "SHIP", version: "2.4" }, as(mira));
    expect(r).toMatchObject({ counts: { total: 20, done: 16 } });
    expect(await h.actions.getReleaseReadiness({ project: "SHIP", version: "2.4" }, as({ accountId: "acc-stranger" }))).toMatchObject({ message: expect.stringMatching(/can't see/) });
    expect(await h.actions.getReleaseReadiness({ project: "SHIP", version: "9.9" }, as(mira))).toMatchObject({ message: expect.stringMatching(/no version/) });
  });
});

describe("end to end with fakes (the demo story)", () => {
  it("propose → second person approves → queued → executed; ledger verifies", async () => {
    const { h, jira, repo, queued, ev } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3,SHIP-9", toStatus: "Done", evidenceIds: ev(["SHIP-3", "SHIP-9"]) }, as(mira));
    const a = await h.resolvers.approve!({ payload: { proposalId: r.proposal!.id }, context: resolverCtx(alex) });
    expect(a).toMatchObject({ ok: true, status: "queued" });
    expect(queued).toEqual([r.proposal!.id]);
    const ex = await h.consumer({ body: { proposalId: r.proposal!.id } });
    expect(ex).toMatchObject({ outcome: "executed" });
    expect((await jira.getIssue("SHIP-9"))!.status.name).toBe("Done");
    expect(jira.property("SHIP-9", "countersign")).toMatchObject({ requester: mira.accountId, approvers: [alex.accountId] });
    expect((await h.actions.getProposalStatus({ proposalId: r.proposal!.id }, as(mira))).message).toMatch(/done: the change was made/);
    const events = (await repo.ledger.all()).map((e) => e.event);
    expect(events).toEqual(["proposed", "approved", "queued", "executed"]);
    expect(await h.resolvers.verifyLedger!({ context: resolverCtx(mira) })).toMatchObject({ ok: true, count: 4 });
    // running the consumer again is harmless
    expect(await h.consumer({ body: { proposalId: r.proposal!.id } })).toMatchObject({ outcome: "skipped" });
  });

  it("release needs two distinct approvers; drift makes a transition stale", async () => {
    const { h, jira } = setup();
    const rel = await h.actions.proposeReleaseVersion({ project: "SHIP", version: "2.4" }, as(alex));
    expect(rel.proposal).toMatchObject({ tier: "two", approvalsNeeded: 2 });
    expect(await h.resolvers.approve!({ payload: { proposalId: rel.proposal!.id }, context: resolverCtx(sam) })).toMatchObject({ ok: true, status: "pending" });

    const tr = await h.actions.proposeTransition({ issueKeys: "SHIP-3,SHIP-9", toStatus: "Done" }, as(mira));
    await h.resolvers.approve!({ payload: { proposalId: tr.proposal!.id }, context: resolverCtx(alex) });
    jira.touch("SHIP-9", { status: { name: "In Progress", category: "indeterminate" } });
    expect(await h.consumer({ body: { proposalId: tr.proposal!.id } })).toMatchObject({ outcome: "stale" });
    expect((await jira.getIssue("SHIP-9"))!.status.name).toBe("In Progress"); // the hand edit stands; Countersign wrote nothing
  });

  it("auto-tier comments queue immediately; the kill switch stops new proposals and queued runs", async () => {
    const { h, jira, queued, repo } = setup();
    const c = await h.actions.proposeComment({ issueKey: "SHIP-14", body: "Moving to 2.5" }, as(mira));
    expect(c.proposal).toMatchObject({ tier: "auto", status: "queued" });
    expect(queued).toEqual([c.proposal!.id]);
    await h.resolvers.setKillSwitch!({ payload: { on: true }, context: resolverCtx(alex) });
    expect(await h.consumer({ body: { proposalId: c.proposal!.id } })).toMatchObject({ outcome: "aborted" });
    expect(jira.writes).toEqual([]);
    expect((await h.actions.proposeComment({ issueKey: "SHIP-14", body: "again" }, as(mira))).violations?.[0]?.code).toBe("paused");
    await h.resolvers.setKillSwitch!({ payload: { on: false }, context: resolverCtx(alex) });
    expect(await h.consumer({ body: { proposalId: c.proposal!.id } })).toMatchObject({ outcome: "executed" });
    expect(verifyChain(await repo.ledger.all(), await repo.ledger.readHead()).ok).toBe(true);
  });

  it("queue view marks what the viewer may decide", async () => {
    const { h } = setup();
    await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    const asMira = (await h.resolvers.queue!({ payload: {}, context: resolverCtx(mira) })) as Array<{ canDecide: boolean; isRequester: boolean }>;
    const asAlex = (await h.resolvers.queue!({ payload: {}, context: resolverCtx(alex) })) as Array<{ canDecide: boolean }>;
    expect(asMira[0]).toMatchObject({ canDecide: false, isRequester: true });
    expect(asAlex[0]).toMatchObject({ canDecide: true });
  });
});

describe("consent reaches Forge from the approve resolver", () => {
  it("decide() doesn't turn a missing-consent error into 'no permission'", async () => {
    const { h, jira } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    jira.userPermissions = async () => { throw Object.assign(new Error("Authentication Required"), { name: "NEEDS_AUTHENTICATION_ERR" }); };
    await expect(h.resolvers.approve!({ payload: { proposalId: r.proposal!.id }, context: resolverCtx(alex) })).rejects.toMatchObject({ name: "NEEDS_AUTHENTICATION_ERR" });
  });
});

describe("P11: channel and agent come from the payload Forge sends (seen on the site)", () => {
  it("a Rovo agent call (payload.context.agentId) is channel rovo, attributed to that agent", async () => {
    const { h, repo } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done", context: { agentId: "ari:cloud:rovo::agent/abc", moduleKey: "propose-transition" } }, as(mira));
    const p = await repo.getProposal(r.proposal!.id);
    expect(p).toMatchObject({ channel: "rovo", agentKey: "ari:cloud:rovo::agent/abc" });
  });
  it("an MCP client call (no agentId) is channel mcp", async () => {
    const { h, repo } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-9", toStatus: "Done", context: { moduleKey: "propose-transition", cloudId: "c" } }, as(mira));
    expect(await repo.getProposal(r.proposal!.id)).toMatchObject({ channel: "mcp", agentKey: "mcp" });
  });
  it("an over-long or non-string agentId can't spoof anything: it is ignored or cut", async () => {
    const { h, repo } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done", context: { agentId: "x".repeat(500) } }, as(mira));
    expect((await repo.getProposal(r.proposal!.id))!.agentKey.length).toBeLessThanOrEqual(200);
    const r2 = await h.actions.proposeTransition({ issueKeys: "SHIP-9", toStatus: "Done", context: { agentId: { evil: true } } }, as(mira));
    expect(await repo.getProposal(r2.proposal!.id)).toMatchObject({ channel: "mcp", agentKey: "mcp" });
  });
});
