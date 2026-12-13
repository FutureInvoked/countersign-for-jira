import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY, mergePolicy, PolicyConfigError, type PolicyDraft } from "../../src/core/policy";
import {
  approvalState,
  checkDecision,
  checkEvidence,
  checkHistory,
  checkTiming,
  expiresAtFor,
  intentKey,
  nextPolicyVersion,
  recheckAtExecution,
  type HistoryEntry,
} from "../../src/core/policy-history";

const NOW = new Date("2026-12-01T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const draft: PolicyDraft = { opType: "transition", projectKey: "SHIP", issueKeys: ["SHIP-9", "SHIP-3"], targetStatus: "Done" };

const entry = (over: Partial<HistoryEntry>): HistoryEntry => ({
  proposalId: "CS-1",
  intentKey: "other",
  status: "executed",
  agentKey: "release-steward",
  requesterAccountId: "acc-mira",
  channel: "rovo",
  at: minutesAgo(10),
  ...over,
});

describe("intentKey", () => {
  it("ignores issue order and status case, and differs by target value", () => {
    const a = intentKey(draft);
    expect(intentKey({ ...draft, issueKeys: ["SHIP-3", "SHIP-9"], targetStatus: "done" })).toBe(a);
    expect(intentKey({ ...draft, targetStatus: "In Review" })).not.toBe(a);
    expect(intentKey({ ...draft, issueKeys: ["SHIP-3"] })).not.toBe(a);
    expect(intentKey({ opType: "edit_field", projectKey: "SHIP", issueKeys: ["SHIP-1"], field: "priority", value: "High" }))
      .not.toBe(intentKey({ opType: "edit_field", projectKey: "SHIP", issueKeys: ["SHIP-1"], field: "priority", value: "Low" }));
    expect(intentKey({ opType: "release_version", projectKey: "SHIP", issueKeys: [], versionName: "2.4" }))
      .not.toBe(intentKey({ opType: "release_version", projectKey: "SHIP", issueKeys: [], versionName: "2.5" }));
  });
});

describe("A-06 rate cap", () => {
  const p = mergePolicy({ maxExecutedPerAgentPerHour: 3 });
  const ctx = { proposalId: "CS-99", agentKey: "release-steward", requesterAccountId: "acc-mira", channel: "rovo" };

  it("the (N+1)th proposal per requester and channel per rolling hour is refused with rate_cap", () => {
    const h = [entry({ proposalId: "CS-1" }), entry({ proposalId: "CS-2", status: "approved" }), entry({ proposalId: "CS-3", status: "queued" })];
    expect(checkHistory(draft, ctx, h, p, NOW).map((v) => v.code)).toContain("rate_cap");
    expect(checkHistory(draft, ctx, h.slice(0, 2), p, NOW).map((v) => v.code)).not.toContain("rate_cap");
  });

  it("rejected, expired, blocked and failed proposals don't count; nor do other requesters, other channels or entries older than an hour", () => {
    const h = [
      entry({ proposalId: "CS-1", status: "rejected" }),
      entry({ proposalId: "CS-2", status: "expired" }),
      entry({ proposalId: "CS-3", status: "blocked" }),
      entry({ proposalId: "CS-4", status: "failed" }),
      entry({ proposalId: "CS-5", requesterAccountId: "acc-sam" }),
      entry({ proposalId: "CS-6", channel: "mcp" }),
      entry({ proposalId: "CS-7", requesterAccountId: "acc-sam", channel: "mcp" }),
      entry({ proposalId: "CS-8", at: minutesAgo(61) }),
      entry({ proposalId: "CS-9", at: minutesAgo(90) }),
      entry({ proposalId: "CS-10", at: minutesAgo(120) }),
    ];
    expect(checkHistory(draft, ctx, h, p, NOW)).toEqual([]);
  });

  it("the proposal itself is never counted against itself", () => {
    const h = [entry({ proposalId: "CS-1" }), entry({ proposalId: "CS-2" }), entry({ proposalId: "CS-99", status: "approved" })];
    expect(checkHistory(draft, ctx, h, p, NOW).map((v) => v.code)).not.toContain("rate_cap");
  });
});

describe("A-07 duplicate intent", () => {
  const ctx = { proposalId: "CS-99", agentKey: "release-steward", requesterAccountId: "acc-mira", channel: "rovo" };
  const key = intentKey(draft);

  it.each(["pending", "approved", "queued", "executing"] as const)("a live (%s) proposal with the same intent blocks", (status) => {
    const v = checkHistory(draft, ctx, [entry({ proposalId: "CS-5", intentKey: key, status })], DEFAULT_POLICY, NOW);
    expect(v.map((x) => x.code)).toContain("duplicate_intent");
    expect(v.find((x) => x.code === "duplicate_intent")?.message).toContain("CS-5");
  });

  it.each(["rejected", "expired", "executed", "failed", "stale", "blocked"] as const)("a %s proposal with the same intent doesn't block", (status) => {
    expect(checkHistory(draft, ctx, [entry({ proposalId: "CS-5", intentKey: key, status })], DEFAULT_POLICY, NOW)).toEqual([]);
  });
});

describe("A-08 separation of duties", () => {
  const one = { requesterAccountId: "mira", tier: "one" as const };
  const two = { requesterAccountId: "mira", tier: "two" as const };

  it("the requester can never approve or reject their own proposal", () => {
    expect(checkDecision(one, "mira", "approve", []).map((v) => v.code)).toEqual(["sod_requester"]);
    expect(checkDecision(one, "mira", "reject", []).map((v) => v.code)).toEqual(["sod_requester"]);
    expect(checkDecision(one, "alex", "approve", [])).toEqual([]);
  });

  it("an approver can't decide twice", () => {
    const prior = [{ approverAccountId: "alex", decision: "approve" as const, payloadHash: "h" }];
    expect(checkDecision(two, "alex", "approve", prior).map((v) => v.code)).toEqual(["already_decided"]);
  });

  it("one-approver tier: one distinct non-requester approval satisfies it", () => {
    const s = approvalState(one, [{ approverAccountId: "alex", decision: "approve", payloadHash: "h" }], "h");
    expect(s).toMatchObject({ needed: 1, approvals: 1, satisfied: true, rejected: false });
  });

  it("two-approver tier: the same approver twice counts once; two distinct non-requesters satisfy it", () => {
    const a = { approverAccountId: "alex", decision: "approve" as const, payloadHash: "h" };
    expect(approvalState(two, [a, a], "h")).toMatchObject({ needed: 2, approvals: 1, satisfied: false });
    expect(approvalState(two, [a, { ...a, approverAccountId: "sam" }], "h")).toMatchObject({ approvals: 2, satisfied: true });
  });

  it("approvals by the requester (if ever stored) never count", () => {
    const s = approvalState(two, [
      { approverAccountId: "mira", decision: "approve", payloadHash: "h" },
      { approverAccountId: "alex", decision: "approve", payloadHash: "h" },
    ], "h");
    expect(s.approvals).toBe(1);
    expect(s.satisfied).toBe(false);
  });

  it("any rejection by a non-requester ends it", () => {
    const s = approvalState(two, [
      { approverAccountId: "alex", decision: "approve", payloadHash: "h" },
      { approverAccountId: "sam", decision: "reject", payloadHash: "h" },
    ], "h");
    expect(s).toMatchObject({ rejected: true, satisfied: false });
  });

  it("approvals that saw a different payload hash don't count (A-09 binding)", () => {
    const s = approvalState(one, [{ approverAccountId: "alex", decision: "approve", payloadHash: "old" }], "new");
    expect(s).toMatchObject({ approvals: 0, satisfied: false, staleApprovals: 1 });
  });

  it("auto tier needs no approvals; blocked tier can never be satisfied", () => {
    expect(approvalState({ requesterAccountId: "mira", tier: "auto" }, [], "h")).toMatchObject({ needed: 0, satisfied: true });
    expect(approvalState({ requesterAccountId: "mira", tier: "blocked" }, [{ approverAccountId: "alex", decision: "approve", payloadHash: "h" }], "h").satisfied).toBe(false);
  });
});

describe("A-10 expiry and clock skew", () => {
  it("expiresAtFor uses the policy TTL (default 24 h)", () => {
    expect(expiresAtFor(NOW, DEFAULT_POLICY).toISOString()).toBe("2026-12-02T12:00:00.000Z");
    expect(expiresAtFor(NOW, mergePolicy({ ttlHours: 2 })).toISOString()).toBe("2026-12-01T14:00:00.000Z");
  });

  it("a proposal past expires_at is expired; just before is fine", () => {
    const created = minutesAgo(60);
    expect(checkTiming(created, NOW, NOW).map((v) => v.code)).toEqual(["expired"]);
    expect(checkTiming(created, new Date(NOW.getTime() + 1), NOW)).toEqual([]);
  });

  it("a proposal dated more than 5 minutes in the future gives clock_skew; within 5 minutes is tolerated", () => {
    expect(checkTiming(new Date(NOW.getTime() + 5 * 60_000 + 1), new Date(NOW.getTime() + 86_400_000), NOW).map((v) => v.code)).toEqual(["clock_skew"]);
    expect(checkTiming(new Date(NOW.getTime() + 5 * 60_000), new Date(NOW.getTime() + 86_400_000), NOW)).toEqual([]);
  });

  it("refuses silly TTLs", () => {
    expect(() => mergePolicy({ ttlHours: 0 })).toThrow(PolicyConfigError);
    expect(() => mergePolicy({ ttlHours: 24 * 31 })).toThrow(PolicyConfigError);
    expect(() => mergePolicy({ maxExecutedPerAgentPerHour: 0 })).toThrow(PolicyConfigError);
  });
});

describe("A-17 policy versions and re-check at execution", () => {
  it("nextPolicyVersion bumps the version and hashes the policy content", () => {
    const v2 = nextPolicyVersion(DEFAULT_POLICY, { tiers: { comment: "one" } }, "admin-1", NOW);
    expect(v2.policy.version).toBe(2);
    expect(v2.policy.tiers.comment).toBe("one");
    expect(v2.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(v2).toMatchObject({ editorAccountId: "admin-1", at: NOW.toISOString() });
    const again = nextPolicyVersion(DEFAULT_POLICY, { tiers: { comment: "one" } }, "admin-2", NOW);
    expect(again.hash).toBe(v2.hash); // the hash is over the policy, not the editor
  });

  it("an unsafe new policy is refused (no version created)", () => {
    expect(() => nextPolicyVersion(DEFAULT_POLICY, { tiers: { release_version: "auto" } }, "admin-1", NOW)).toThrow(PolicyConfigError);
  });

  it("a proposal allowed under v1 but blocked under a stricter v2 is refused with policy_changed", () => {
    const v2 = nextPolicyVersion(DEFAULT_POLICY, { projectsInScope: ["OPS"] }, "admin", NOW).policy;
    const r = recheckAtExecution(draft, { tier: "one", policyVersion: 1 }, v2, NOW);
    expect(r.allowed).toBe(false);
    expect(r.codes).toEqual(expect.arrayContaining(["policy_changed", "scope"]));
  });

  it("a stricter tier under the new policy wins (more approvals needed); a looser one never lowers it", () => {
    const stricter = nextPolicyVersion(DEFAULT_POLICY, { tiers: { transition: "two" } }, "admin", NOW).policy;
    expect(recheckAtExecution(draft, { tier: "one", policyVersion: 1 }, stricter, NOW)).toMatchObject({ allowed: true, tier: "two" });
    const looser = nextPolicyVersion(DEFAULT_POLICY, { tiers: { transition: "auto" } }, "admin", NOW).policy;
    expect(recheckAtExecution(draft, { tier: "one", policyVersion: 1 }, looser, NOW)).toMatchObject({ allowed: true, tier: "one" });
  });

  it("same version but a freeze that started since: refused with freeze, not policy_changed", () => {
    const p = mergePolicy({ version: 1, freezeWindows: [{ label: "Freeze", start: "2026-12-01T00:00:00Z", end: "2026-12-02T00:00:00Z" }] });
    const r = recheckAtExecution(draft, { tier: "one", policyVersion: 1 }, p, NOW);
    expect(r.codes).toContain("freeze");
    expect(r.codes).not.toContain("policy_changed");
  });
});

describe("A-18 evidence citations", () => {
  const known = new Set(["ev-1", "ev-2", "ev-3"]);

  it("all cited IDs known → cited", () => {
    expect(checkEvidence(["ev-1", "ev-3"], known, "one", DEFAULT_POLICY)).toEqual({ uncited: false, unknownIds: [], violations: [] });
  });

  it("unknown IDs or no citations → uncited=true but not blocked by default", () => {
    expect(checkEvidence(["ev-1", "ev-404"], known, "one", DEFAULT_POLICY)).toMatchObject({ uncited: true, unknownIds: ["ev-404"], violations: [] });
    expect(checkEvidence([], known, "two", DEFAULT_POLICY)).toMatchObject({ uncited: true, violations: [] });
  });

  it("if the policy requires citations for the tier, uncited proposals are blocked", () => {
    const p = mergePolicy({ requireCitationsFor: ["two"] });
    expect(checkEvidence([], known, "two", p).violations.map((v) => v.code)).toEqual(["uncited"]);
    expect(checkEvidence([], known, "one", p).violations).toEqual([]);
    expect(checkEvidence(["ev-2"], known, "two", p).violations).toEqual([]);
  });

  it("refuses requireCitationsFor values that aren't tiers", () => {
    expect(() => mergePolicy({ requireCitationsFor: ["always"] as never })).toThrow(PolicyConfigError);
  });
});
