/**
 * Proposal lifecycle: create → decide → canExecute, plus the state machine.
 *
 *   pending ──approve(s)──▶ approved ──▶ queued ──▶ executing ──▶ executed
 *      │                       │           │            └──▶ failed | stale | queued (paused / rate cap) | expired | blocked
 *      ├─▶ rejected            ├─▶ expired ├─▶ stale | blocked | failed
 *      ├─▶ expired             ├─▶ stale
 *      ├─▶ blocked             └─▶ blocked   (re-check under a stricter policy)
 *      └─▶ stale
 *
 * Every decision binds to the payload hash; canExecute re-derives the hash from the stored
 * ops + preconditions, re-runs the policy, and recounts approvals against the current hash.
 * The agent's reason and evidence never reach execution. Pure: no @forge imports.
 */
import { payloadHash, type OpCall, type Precondition } from "./hash";
import { evaluateStatic, normalisePolicy, type PolicyConfig, type PolicyDraft, type Tier, type Violation } from "./policy";
import {
  approvalState,
  checkDecision,
  checkEvidence,
  checkHistory,
  checkTiming,
  expiresAtFor,
  intentKey,
  recheckAtExecution,
  type ApprovalRecord,
  type HistoryEntry,
  type ProposalStatus,
} from "./policy-history";

export type Channel = "rovo" | "mcp" | "ui";

export interface DiffRow {
  issueKey: string;
  field: string;
  before: unknown;
  after: unknown;
}

export interface KillSwitch {
  on: boolean;
  byAccountId?: string;
  at?: string;
}

export interface Proposal {
  id: string;
  createdAt: string;
  expiresAt: string;
  channel: Channel;
  agentKey: string;
  requesterAccountId: string;
  opType: PolicyDraft["opType"];
  projectKey: string;
  draft: PolicyDraft;
  ops: OpCall[];
  preconditions: Precondition[];
  diff: DiffRow[];
  evidenceIds: string[];
  uncited: boolean;
  reason: string;
  intentKey: string;
  payloadHash: string;
  tier: Tier;
  policyVersion: number;
  policyViolations: Violation[];
  status: ProposalStatus;
}

export interface NewProposal {
  id: string;
  now: Date;
  channel: Channel;
  agentKey: string;
  requesterAccountId: string;
  draft: PolicyDraft;
  ops: OpCall[];
  preconditions: Precondition[];
  diff: DiffRow[];
  evidenceIds: string[];
  knownEvidenceIds: ReadonlySet<string>;
  reason: string;
}

export interface DecidedApproval extends ApprovalRecord {
  at: string;
}

const ALLOWED: Record<ProposalStatus, readonly ProposalStatus[]> = {
  pending: ["approved", "rejected", "expired", "blocked", "stale"],
  approved: ["queued", "expired", "stale", "blocked"],
  queued: ["executing", "stale", "blocked", "failed"],
  executing: ["executed", "failed", "stale", "queued", "expired", "blocked"], // queued: paused or over the rate cap; expired/blocked: checks on taking over a dead run
  rejected: [],
  expired: [],
  blocked: [],
  executed: [],
  failed: [],
  stale: [],
};

export class IllegalTransition extends Error {
  constructor(from: ProposalStatus, to: ProposalStatus) {
    super(`a ${from} proposal can't become ${to}`);
    this.name = "IllegalTransition";
  }
}

export function moveTo(p: Proposal, to: ProposalStatus): Proposal {
  if (!ALLOWED[p.status].includes(to)) throw new IllegalTransition(p.status, to);
  return { ...p, status: to };
}

export function createProposal(
  n: NewProposal,
  policy: PolicyConfig,
  history: HistoryEntry[],
  killSwitch: KillSwitch,
): { proposal: Proposal | null; violations: Violation[] } {
  if (killSwitch.on) {
    return { proposal: null, violations: [{ code: "paused", message: "Countersign is paused by an admin; no new proposals are accepted" }] };
  }
  policy = normalisePolicy(policy); // F-16: a malformed stored policy must not crash proposing
  const fixed = evaluateStatic(n.draft, policy, n.now);
  const history_ = checkHistory(n.draft, { proposalId: n.id, agentKey: n.agentKey, requesterAccountId: n.requesterAccountId, channel: n.channel }, history, policy, n.now);
  const evidence = checkEvidence(n.evidenceIds, n.knownEvidenceIds, fixed.tier, policy);
  const violations: Violation[] = [...fixed.violations, ...history_, ...evidence.violations];
  if (!n.ops.length) violations.push({ code: "no_ops", message: "the proposal has no Jira calls to run" });

  const tier: Tier = violations.length ? "blocked" : fixed.tier;
  const proposal: Proposal = {
    id: n.id,
    createdAt: n.now.toISOString(),
    expiresAt: expiresAtFor(n.now, policy).toISOString(),
    channel: n.channel,
    agentKey: n.agentKey,
    requesterAccountId: n.requesterAccountId,
    opType: n.draft.opType,
    projectKey: n.draft.projectKey,
    draft: n.draft,
    ops: n.ops,
    preconditions: n.preconditions,
    diff: n.diff,
    evidenceIds: n.evidenceIds,
    uncited: evidence.uncited,
    reason: n.reason,
    intentKey: intentKey(n.draft),
    payloadHash: payloadHash({ opType: n.draft.opType, ops: n.ops, preconditions: n.preconditions }),
    tier,
    policyVersion: policy.version,
    policyViolations: violations,
    status: violations.length ? "blocked" : tier === "auto" ? "approved" : "pending",
  };
  return { proposal, violations };
}

export function decide(
  p: Proposal,
  actorAccountId: string,
  choice: "approve" | "reject",
  prior: ApprovalRecord[],
  now: Date,
): { proposal: Proposal; approval: DecidedApproval | null; violations: Violation[] } {
  const refuse = (violations: Violation[]) => ({ proposal: p, approval: null, violations });
  if (p.status !== "pending") return refuse([{ code: "not_pending", message: `this proposal is ${p.status}` }]);
  const timing = checkTiming(new Date(p.createdAt), new Date(p.expiresAt), now);
  if (timing.length) return refuse(timing);
  const sod = checkDecision(p, actorAccountId, choice, prior);
  if (sod.length) return refuse(sod);

  const approval: DecidedApproval = { approverAccountId: actorAccountId, decision: choice, payloadHash: p.payloadHash, at: now.toISOString() };
  const state = approvalState(p, [...prior, approval], p.payloadHash);
  const next = state.rejected ? moveTo(p, "rejected") : state.satisfied ? moveTo(p, "approved") : p;
  return { proposal: next, approval, violations: [] };
}

function hashOf(p: Pick<Proposal, "opType" | "ops" | "preconditions">): string {
  return payloadHash({ opType: p.opType, ops: p.ops, preconditions: p.preconditions });
}

function canExecuteImpl(
  p: Proposal,
  approvals: ApprovalRecord[],
  env: { now: Date; policy: PolicyConfig; killSwitch: KillSwitch },
): { ok: boolean; codes: string[]; tier: Tier } {
  const codes: string[] = [];
  if (p.status !== "approved" && p.status !== "queued") codes.push("bad_status");
  if (env.killSwitch.on) codes.push("kill_switch");
  if (hashOf(p) !== p.payloadHash || p.draft.opType !== p.opType) codes.push("hash_mismatch");
  codes.push(...checkTiming(new Date(p.createdAt), new Date(p.expiresAt), env.now).map((v) => v.code));
  const re = recheckAtExecution(p.draft, { tier: p.tier, policyVersion: p.policyVersion }, env.policy, env.now);
  codes.push(...re.codes);
  const tier = re.tier;
  if (!approvalState({ requesterAccountId: p.requesterAccountId, tier }, approvals, p.payloadHash).satisfied) codes.push("not_approved");
  return { ok: codes.length === 0, codes: [...new Set(codes)], tier };
}

/** canExecute(p, approvals, env); canExecute.hashOf(p) recomputes the payload hash from stored fields. */
export const canExecute = Object.assign(canExecuteImpl, { hashOf });
