/**
 * Shared contract every Repo implementation must pass. InMemoryRepo runs it locally;
 * the Forge SQL repo runs it on the dev site through a debug harness in P2.
 */
import { describe, expect, it } from "vitest";
import type { Repo } from "../../src/adapters/ports";
import { appendWithRetry, buildNext, DuplicateSeqError, verifyAgainstAnchor, verifyChain } from "../../src/core/ledger";
import { DEFAULT_POLICY } from "../../src/core/policy";
import { nextPolicyVersion } from "../../src/core/policy-history";
import { createProposal, type NewProposal, type Proposal } from "../../src/core/proposal";

const NOW = new Date("2026-12-01T12:00:00Z");

export function sampleProposal(id: string, over: Partial<NewProposal> = {}): Proposal {
  const n: NewProposal = {
    id,
    now: NOW,
    channel: "rovo",
    agentKey: "release-steward",
    requesterAccountId: "acc-mira",
    draft: { opType: "transition", projectKey: "SHIP", issueKeys: ["SHIP-3", "SHIP-9"], targetStatus: "Done" },
    ops: [
      { method: "POST", path: "/rest/api/3/issue/SHIP-3/transitions", body: { transition: { id: "31" } } },
      { method: "POST", path: "/rest/api/3/issue/SHIP-9/transitions", body: { transition: { id: "31" } } },
    ],
    preconditions: [
      { issueKey: "SHIP-3", updated: "2026-11-30T09:03:00.000+0000", status: "Resolved" },
      { issueKey: "SHIP-9", updated: "2026-11-30T09:09:00.000+0000", status: "Resolved" },
    ],
    diff: [{ issueKey: "SHIP-3", field: "status", before: "Resolved", after: "Done" }],
    evidenceIds: ["ev-SHIP-3"],
    knownEvidenceIds: new Set(["ev-SHIP-3"]),
    reason: "resolved and verified",
    ...over,
  };
  return createProposal(n, DEFAULT_POLICY, [], { on: false }).proposal!;
}

export function runRepoContract(name: string, make: () => Promise<Repo> | Repo) {
  describe(`Repo contract: ${name}`, () => {
    it("issues increasing CS-n ids", async () => {
      const r = await make();
      const a = await r.nextProposalId();
      const b = await r.nextProposalId();
      expect(a).toMatch(/^CS-\d+$/);
      expect(Number(b.slice(3))).toBeGreaterThan(Number(a.slice(3)));
    });

    it("stores and returns proposals exactly (deep equal), refuses duplicate ids", async () => {
      const r = await make();
      const p = sampleProposal("CS-1");
      await r.insertProposal(p);
      expect(await r.getProposal("CS-1")).toEqual(p);
      expect(await r.getProposal("CS-404")).toBeNull();
      await expect(r.insertProposal(p)).rejects.toThrow();
    });

    it("setStatus is compare-and-set", async () => {
      const r = await make();
      await r.insertProposal(sampleProposal("CS-1"));
      expect(await r.setStatus("CS-1", "pending", "approved", NOW.toISOString())).toBe(true);
      expect(await r.setStatus("CS-1", "pending", "rejected", NOW.toISOString())).toBe(false);
      expect((await r.getProposal("CS-1"))!.status).toBe("approved");
      expect(await r.setStatus("CS-1", "approved", "queued", NOW.toISOString(), { jobId: "j1" })).toBe(true);
      expect(await r.getResult("CS-1")).toEqual({ jobId: "j1" });
      expect(await r.setStatus("CS-404", "pending", "approved", NOW.toISOString())).toBe(false);
    });

    it("lists with filters (status, channel, agent, issue) newest first, with a limit", async () => {
      const r = await make();
      await r.insertProposal(sampleProposal("CS-1"));
      await r.insertProposal(sampleProposal("CS-2", { channel: "mcp", agentKey: "mcp:claude", now: new Date(NOW.getTime() + 1000) }));
      await r.insertProposal(sampleProposal("CS-3", { draft: { opType: "comment", projectKey: "SHIP", issueKeys: ["SHIP-14"], commentBody: "x" }, now: new Date(NOW.getTime() + 2000) }));
      expect((await r.listProposals()).map((p) => p.id)).toEqual(["CS-3", "CS-2", "CS-1"]);
      expect((await r.listProposals({ channel: "mcp" })).map((p) => p.id)).toEqual(["CS-2"]);
      expect((await r.listProposals({ agentKey: "release-steward" })).map((p) => p.id)).toEqual(["CS-3", "CS-1"]);
      expect((await r.listProposals({ issueKey: "SHIP-14" })).map((p) => p.id)).toEqual(["CS-3"]);
      expect((await r.listProposals({ status: ["approved"] })).map((p) => p.id)).toEqual(["CS-3"]); // comment = auto → approved
      expect(await r.listProposals({ limit: 1 })).toHaveLength(1);
    });

    it("review R5: lists the projects that have proposals, and filters by project before the limit", async () => {
      const r = await make();
      expect(await r.proposalProjects()).toEqual([]);
      await r.insertProposal(sampleProposal("CS-1"));
      for (let i = 2; i <= 4; i++) {
        await r.insertProposal(sampleProposal(`CS-${i}`, { draft: { opType: "transition", projectKey: "OPS", issueKeys: [`OPS-${i}`], targetStatus: "Done" }, now: new Date(NOW.getTime() + i * 1000) }));
      }
      expect((await r.proposalProjects()).sort()).toEqual(["OPS", "SHIP"]);
      expect((await r.listProposals({ projectKeys: ["SHIP"], limit: 2 })).map((p) => p.id)).toEqual(["CS-1"]);
      expect((await r.listProposals({ projectKeys: ["OPS", "SHIP"], limit: 2 })).map((p) => p.id)).toEqual(["CS-4", "CS-3"]);
      expect(await r.listProposals({ projectKeys: [] })).toEqual([]);
    });

    it("history reflects status and the time of the last status change", async () => {
      const r = await make();
      await r.insertProposal(sampleProposal("CS-1"));
      await r.setStatus("CS-1", "pending", "approved", "2026-12-01T12:30:00.000Z");
      const h = await r.history(new Date("2026-12-01T00:00:00Z"));
      expect(h).toEqual([expect.objectContaining({ proposalId: "CS-1", status: "approved", agentKey: "release-steward", at: new Date("2026-12-01T12:30:00.000Z") })]);
      expect(await r.history(new Date("2026-12-02T00:00:00Z"))).toEqual([]);
    });

    it("approvals are stored per proposal in order", async () => {
      const r = await make();
      await r.insertApproval({ proposalId: "CS-1", approverAccountId: "acc-alex", decision: "approve", payloadHash: "h", at: "2026-12-01T12:01:00.000Z" });
      await r.insertApproval({ proposalId: "CS-1", approverAccountId: "acc-sam", decision: "approve", payloadHash: "h", at: "2026-12-01T12:02:00.000Z" });
      await r.insertApproval({ proposalId: "CS-2", approverAccountId: "acc-sam", decision: "reject", payloadHash: "h", at: "2026-12-01T12:03:00.000Z" });
      expect((await r.listApprovals("CS-1")).map((a) => a.approverAccountId)).toEqual(["acc-alex", "acc-sam"]);
    });

    it("markOpDone is idempotent per (proposal, op index)", async () => {
      const r = await make();
      const d = { proposalId: "CS-1", opIndex: 0, idempotencyKey: "CS-1:0", status: 204, at: NOW.toISOString() };
      expect(await r.markOpDone(d)).toBe(true);
      expect(await r.markOpDone(d)).toBe(false);
      expect(await r.markOpDone({ ...d, opIndex: 1, idempotencyKey: "CS-1:1" })).toBe(true);
      expect((await r.doneOps("CS-1")).map((x) => x.opIndex)).toEqual([0, 1]);
    });

    it("op claims: exclusive before the write, listed as done only once finished, released when refused", async () => {
      const r = await make();
      const c = { proposalId: "CS-1", opIndex: 0, idempotencyKey: "CS-1:0", at: NOW.toISOString() };
      expect(await r.claimOp(c)).toBe(true);
      expect(await r.claimOp(c)).toBe(false);
      expect(await r.doneOps("CS-1")).toEqual([]);
      await r.finishOp("CS-1", 0, 204, NOW.toISOString());
      expect((await r.doneOps("CS-1")).map((x) => [x.opIndex, x.status])).toEqual([[0, 204]]);
      await r.releaseOp("CS-1", 0); // a finished op can't be released
      expect(await r.claimOp(c)).toBe(false);
      expect(await r.claimOp({ ...c, opIndex: 1, idempotencyKey: "CS-1:1" })).toBe(true);
      await r.releaseOp("CS-1", 1);
      expect(await r.claimOp({ ...c, opIndex: 1, idempotencyKey: "CS-1:1" })).toBe(true);
    });

    it("run lease: only an expired lease in the named status can be taken, and only once", async () => {
      const r = await make();
      await r.insertProposal({ ...sampleProposal("CS-1"), status: "approved" });
      await r.setStatus("CS-1", "approved", "queued", "2026-12-01T12:00:01.000Z");
      await r.setStatus("CS-1", "queued", "executing", "2026-12-01T12:00:02.000Z");
      expect(await r.renewLease("CS-1", "executing", "2026-12-01T12:00:02.000Z", "2026-12-01T12:10:00.000Z")).toBe(false); // not older
      expect(await r.renewLease("CS-1", "queued", "2026-12-01T12:30:00.000Z", "2026-12-01T12:30:00.000Z")).toBe(false); // wrong status
      expect(await r.renewLease("CS-1", "executing", "2026-12-01T12:20:00.000Z", "2026-12-01T12:36:00.000Z")).toBe(true);
      expect(await r.renewLease("CS-1", "executing", "2026-12-01T12:20:00.000Z", "2026-12-01T12:36:01.000Z")).toBe(false); // already taken
      expect(await r.renewLease("CS-9", "executing", "2026-12-01T12:20:00.000Z", "2026-12-01T12:36:00.000Z")).toBe(false);
    });

    it("policy: default first, versions only advance by one", async () => {
      const r = await make();
      expect(await r.getPolicy()).toEqual(DEFAULT_POLICY);
      const v2 = nextPolicyVersion(DEFAULT_POLICY, { tiers: { comment: "one" } }, "acc-alex", NOW);
      expect(await r.savePolicyVersion(v2)).toBe(true);
      expect(await r.savePolicyVersion(v2)).toBe(false);
      expect((await r.getPolicy()).tiers.comment).toBe("one");
      const v4 = { ...v2, policy: { ...v2.policy, version: 4 } };
      expect(await r.savePolicyVersion(v4)).toBe(false);
      expect((await r.listPolicyVersions()).map((v) => v.policy.version)).toEqual([2]);
    });

    it("kill switch defaults off and round-trips", async () => {
      const r = await make();
      expect(await r.getKillSwitch()).toEqual({ on: false });
      await r.setKillSwitch({ on: true, byAccountId: "acc-alex", at: NOW.toISOString() });
      expect(await r.getKillSwitch()).toMatchObject({ on: true });
    });

    it("ledger store: PK on seq, forward-only head, all() in seq order", async () => {
      const r = await make();
      const a = buildNext(null, { at: NOW.toISOString(), event: "proposed", proposalId: "CS-1", actorAccountId: "acc-mira", data: {} });
      const b = buildNext(a, { at: NOW.toISOString(), event: "approved", proposalId: "CS-1", actorAccountId: "acc-alex", data: {} });
      await r.ledger.insert(a);
      await r.ledger.writeHead({ seq: 1, hash: a.hash });
      await expect(r.ledger.insert(a)).rejects.toBeInstanceOf(DuplicateSeqError);
      await r.ledger.insert(b);
      await r.ledger.writeHead({ seq: 2, hash: b.hash });
      await r.ledger.writeHead({ seq: 1, hash: a.hash }); // stale writer: ignored
      expect(await r.ledger.readHead()).toEqual({ seq: 2, hash: b.hash });
      expect(await r.ledger.anchor()).toEqual({ seq: 2, hash: b.hash });
      const all = await r.ledger.all();
      expect(verifyChain(all, await r.ledger.readHead())).toMatchObject({ ok: true, count: 2 });
    });

    it("F-05 ledger store: readHead is the stored tip, anchor is separate, hashAt reads a stored row", async () => {
      const r = await make();
      expect(await r.ledger.readHead()).toBeNull();
      expect(await r.ledger.anchor()).toBeNull();
      expect(await r.ledger.hashAt(1)).toBeNull();
      const a = buildNext(null, { at: NOW.toISOString(), event: "proposed", proposalId: "CS-1", actorAccountId: "acc-mira", data: {} });
      const b = buildNext(a, { at: NOW.toISOString(), event: "approved", proposalId: "CS-1", actorAccountId: "acc-alex", data: {} });
      await r.ledger.insert(a);
      await r.ledger.writeHead({ seq: 1, hash: a.hash });
      await r.ledger.insert(b); // anchor write for b "lost"
      expect(await r.ledger.readHead()).toEqual({ seq: 2, hash: b.hash });
      expect(await r.ledger.anchor()).toEqual({ seq: 1, hash: a.hash });
      expect(await r.ledger.hashAt(1)).toBe(a.hash);
      expect(await r.ledger.hashAt(2)).toBe(b.hash);
      expect(await r.ledger.hashAt(3)).toBeNull();
      expect(verifyAgainstAnchor(await r.ledger.all(), await r.ledger.anchor())).toMatchObject({ ok: true, count: 2, unanchored: 1 });
      const c = await appendWithRetry(r.ledger, { at: NOW.toISOString(), event: "queued", proposalId: "CS-1", actorAccountId: null, data: {} });
      expect(await r.ledger.anchor()).toEqual({ seq: 3, hash: c.hash });
    });

    it("F-05 ledger store: appends keep recording but never move an anchor the stored chain no longer holds", async () => {
      const r = await make();
      const at = NOW.toISOString();
      const a = buildNext(null, { at, event: "proposed", proposalId: "CS-1", actorAccountId: "acc-mira", data: {} });
      await r.ledger.insert(a);
      // an anchor the table does not hold (as after truncation): seq 3 does not exist yet
      const stale = { seq: 3, hash: "f".repeat(64) };
      await r.ledger.writeHead(stale);
      for (let i = 0; i < 4; i++) await appendWithRetry(r.ledger, { at, event: "policy_blocked", proposalId: null, actorAccountId: "acc-mira", data: { i } });
      expect((await r.ledger.all()).map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(await r.ledger.anchor()).toEqual(stale);
      expect(verifyAgainstAnchor(await r.ledger.all(), await r.ledger.anchor())).toMatchObject({ ok: false, firstBadSeq: 3 });
    });
  });
}
