import { describe, expect, it } from "vitest";
import type { OpCall, Precondition } from "../../src/core/hash";
import { DEFAULT_POLICY, mergePolicy, type PolicyDraft } from "../../src/core/policy";
import type { ApprovalRecord } from "../../src/core/policy-history";
import {
  canExecute,
  createProposal,
  decide,
  IllegalTransition,
  moveTo,
  type NewProposal,
  type Proposal,
} from "../../src/core/proposal";

const NOW = new Date("2026-12-01T12:00:00Z");
const later = (min: number) => new Date(NOW.getTime() + min * 60_000);
const OFF = { on: false };
const ON = { on: true, byAccountId: "admin", at: NOW.toISOString() };

const draft: PolicyDraft = { opType: "transition", projectKey: "SHIP", issueKeys: ["SHIP-3", "SHIP-9"], targetStatus: "Done" };
const ops: OpCall[] = [
  { method: "POST", path: "/rest/api/3/issue/SHIP-3/transitions", body: { transition: { id: "31" } } },
  { method: "POST", path: "/rest/api/3/issue/SHIP-9/transitions", body: { transition: { id: "31" } } },
];
const preconditions: Precondition[] = [
  { issueKey: "SHIP-3", updated: "2026-12-01T10:00:00.000+0000", status: "Resolved" },
  { issueKey: "SHIP-9", updated: "2026-12-01T10:05:00.000+0000", status: "Resolved" },
];
const base = (over: Partial<NewProposal> = {}): NewProposal => ({
  id: "CS-7",
  now: NOW,
  channel: "rovo",
  agentKey: "release-steward",
  requesterAccountId: "mira",
  draft,
  ops,
  preconditions,
  diff: [{ issueKey: "SHIP-3", field: "status", before: "Resolved", after: "Done" }],
  evidenceIds: ["ev-3", "ev-9"],
  knownEvidenceIds: new Set(["ev-3", "ev-9"]),
  reason: "Both resolved and verified",
  ...over,
});
const env = (over: Partial<Parameters<typeof canExecute>[2]> = {}) => ({ now: later(5), policy: DEFAULT_POLICY, killSwitch: OFF, ...over });

function approved(): { p: Proposal; approvals: ApprovalRecord[] } {
  const { proposal } = createProposal(base(), DEFAULT_POLICY, [], OFF);
  const r = decide(proposal!, "alex", "approve", [], later(1));
  expect(r.violations).toEqual([]);
  return { p: r.proposal, approvals: [r.approval!] };
}

describe("createProposal", () => {
  it("stores tier, payload hash, policy version, expiry and evidence state; status pending for tier one", () => {
    const { proposal, violations } = createProposal(base(), DEFAULT_POLICY, [], OFF);
    expect(violations).toEqual([]);
    expect(proposal).toMatchObject({ id: "CS-7", status: "pending", tier: "one", policyVersion: 1, uncited: false });
    expect(proposal!.payloadHash).toMatch(/^[0-9a-f]{64}$/);
    expect(proposal!.expiresAt).toBe("2026-12-02T12:00:00.000Z");
  });

  it("auto tier goes straight to approved (it still has to pass canExecute)", () => {
    const { proposal } = createProposal(
      base({ draft: { opType: "comment", projectKey: "SHIP", issueKeys: ["SHIP-14"], commentBody: "Moved to 2.5" }, ops: [ops[0]!], preconditions: [preconditions[0]!] }),
      DEFAULT_POLICY, [], OFF,
    );
    expect(proposal).toMatchObject({ tier: "auto", status: "approved" });
  });

  it("a policy-blocked proposal is stored as blocked with its violations (so the queue shows why)", () => {
    const { proposal, violations } = createProposal(base({ draft: { ...draft, targetStatus: "Won't Do" } }), DEFAULT_POLICY, [], OFF);
    expect(proposal).toMatchObject({ status: "blocked", tier: "blocked" });
    expect(violations.map((v) => v.code)).toContain("status_not_allowed");
    expect(proposal!.policyViolations.map((v) => v.code)).toContain("status_not_allowed");
  });

  it("A-11 kill switch on: nothing is stored and the answer is paused", () => {
    const r = createProposal(base(), DEFAULT_POLICY, [], ON);
    expect(r.proposal).toBeNull();
    expect(r.violations.map((v) => v.code)).toEqual(["paused"]);
  });

  it("uncited evidence is flagged; blocked only when the policy requires citations for the tier", () => {
    const r1 = createProposal(base({ evidenceIds: ["ev-404"] }), DEFAULT_POLICY, [], OFF);
    expect(r1.proposal).toMatchObject({ uncited: true, status: "pending" });
    const strict = mergePolicy({ requireCitationsFor: ["one"] });
    const r2 = createProposal(base({ evidenceIds: [] }), strict, [], OFF);
    expect(r2.proposal).toMatchObject({ status: "blocked" });
    expect(r2.violations.map((v) => v.code)).toContain("uncited");
  });

  it("refuses a proposal whose ops are empty for an op type that needs them", () => {
    const r = createProposal(base({ ops: [] }), DEFAULT_POLICY, [], OFF);
    expect(r.violations.map((v) => v.code)).toContain("no_ops");
  });
});

describe("decide()", () => {
  it("one approver → approved; the approval record carries the payload hash it saw", () => {
    const { p, approvals } = approved();
    expect(p.status).toBe("approved");
    expect(approvals[0]).toMatchObject({ approverAccountId: "alex", decision: "approve", payloadHash: p.payloadHash });
  });

  it("two-approver tier stays pending after one approval", () => {
    const { proposal } = createProposal(base({ draft: { opType: "release_version", projectKey: "SHIP", issueKeys: [], versionName: "2.4" }, ops: [{ method: "PUT", path: "/rest/api/3/version/10001", body: { released: true } }], preconditions: [] }), DEFAULT_POLICY, [], OFF);
    const a = decide(proposal!, "alex", "approve", [], later(1));
    expect(a.proposal.status).toBe("pending");
    const b = decide(a.proposal, "sam", "approve", [a.approval!], later(2));
    expect(b.proposal.status).toBe("approved");
  });

  it("a rejection ends it; the requester can't decide; decisions after expiry are refused", () => {
    const { proposal } = createProposal(base(), DEFAULT_POLICY, [], OFF);
    expect(decide(proposal!, "alex", "reject", [], later(1)).proposal.status).toBe("rejected");
    const self = decide(proposal!, "mira", "approve", [], later(1));
    expect(self.violations.map((v) => v.code)).toEqual(["sod_requester"]);
    expect(self.proposal.status).toBe("pending");
    expect(self.approval).toBeNull();
    const late = decide(proposal!, "alex", "approve", [], later(24 * 60));
    expect(late.violations.map((v) => v.code)).toEqual(["expired"]);
  });

  it("can't decide on a proposal that isn't pending", () => {
    const { p } = approved();
    expect(decide(p, "sam", "approve", [], later(2)).violations.map((v) => v.code)).toEqual(["not_pending"]);
  });
});

describe("A-09 canExecute()", () => {
  it("an approved, untouched proposal can execute", () => {
    const { p, approvals } = approved();
    expect(canExecute(p, approvals, env())).toEqual({ ok: true, codes: [], tier: "one" });
  });

  it("if the stored ops are changed after approval, execution is refused with hash_mismatch", () => {
    const { p, approvals } = approved();
    const tampered: Proposal = structuredClone(p);
    (tampered.ops[1]!.body as { transition: { id: string } }).transition.id = "99";
    expect(canExecute(tampered, approvals, env()).codes).toContain("hash_mismatch");
    const tampered2: Proposal = { ...structuredClone(p), preconditions: [preconditions[0]!] };
    expect(canExecute(tampered2, approvals, env()).codes).toContain("hash_mismatch");
  });

  it("if both the ops AND the stored hash are rewritten, the approvals no longer match → not_approved", () => {
    const { p, approvals } = approved();
    const t: Proposal = structuredClone(p);
    t.ops = [ops[0]!];
    t.payloadHash = canExecute.hashOf(t);
    expect(canExecute(t, approvals, env()).codes).toContain("not_approved");
  });

  it("A-11 kill switch on: execution is refused", () => {
    const { p, approvals } = approved();
    expect(canExecute(p, approvals, env({ killSwitch: ON })).codes).toContain("kill_switch");
  });

  it("refuses when not approved, expired, or blocked by a stricter policy (stricter tier needs more approvals)", () => {
    const { proposal } = createProposal(base(), DEFAULT_POLICY, [], OFF);
    expect(canExecute(proposal!, [], env()).codes).toContain("not_approved");
    const { p, approvals } = approved();
    expect(canExecute(p, approvals, env({ now: later(24 * 60 + 1) })).codes).toContain("expired");
    const scoped = mergePolicy({ version: 2, projectsInScope: ["OPS"] });
    expect(canExecute(p, approvals, env({ policy: scoped })).codes).toEqual(expect.arrayContaining(["policy_changed", "scope"]));
    const stricter = mergePolicy({ version: 2, tiers: { transition: "two" } });
    expect(canExecute(p, approvals, env({ policy: stricter }))).toMatchObject({ ok: false, tier: "two" });
    expect(canExecute(p, approvals, env({ policy: stricter })).codes).toContain("not_approved");
  });

  it("refuses statuses that can't run (rejected, executed, blocked…)", () => {
    const { p, approvals } = approved();
    for (const status of ["rejected", "executed", "blocked", "expired", "failed", "stale", "pending"] as const) {
      expect(canExecute({ ...p, status }, approvals, env()).codes, status).toContain("bad_status");
    }
  });
});

describe("state machine", () => {
  it("allows the documented path and nothing else", () => {
    const { p } = approved();
    const q = moveTo(p, "queued");
    const e = moveTo(q, "executing");
    expect(moveTo(e, "executed").status).toBe("executed");
    expect(() => moveTo(p, "executed")).toThrow(IllegalTransition);
    expect(() => moveTo(moveTo(e, "executed"), "queued")).toThrow(IllegalTransition);
    expect(() => moveTo({ ...p, status: "rejected" }, "approved")).toThrow(IllegalTransition);
  });

  it("moveTo never mutates its input", () => {
    const { p } = approved();
    const before = structuredClone(p);
    moveTo(p, "queued");
    expect(p).toEqual(before);
  });
});
