/**
 * Policy rules that need history, people or time (F4b):
 *   rate_cap          per requester and channel, rolling hour, counts committed intents only; checked when
 *                     proposing and again before a run (F-06)
 *   duplicate_intent  one live proposal per (op, project, sorted targets, value)
 *   sod_requester     the requester can never approve or reject their own proposal
 *   already_decided   one decision per approver
 *   expired / clock_skew
 *   policy_changed    re-check at execution under the current policy; stricter wins
 *   uncited           evidence citations, required per tier if the policy says so
 *
 * Ported from reference/paypal-cashdesk/policy.py and queue.py. Pure: no @forge imports.
 */
import { canonical } from "./canonical";
import { sha256Hex } from "./hash";
import {
  evaluateStatic,
  mergePolicy,
  normalisePolicy,
  TIER_RANK,
  type Decision,
  type PolicyConfig,
  type PolicyDraft,
  type Tier,
  type Violation,
  decision,
} from "./policy";

export const PROPOSAL_STATUSES = [
  "pending", "approved", "rejected", "expired", "blocked", "queued", "executing", "executed", "failed", "stale",
] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

/** Statuses that hold an intent open: a second identical proposal is a duplicate. */
export const LIVE_STATUSES: ReadonlySet<ProposalStatus> = new Set(["pending", "approved", "queued", "executing"]);
/** Statuses that count against the rate cap (a human said yes, or it ran). */
export const COUNTED_STATUSES: ReadonlySet<ProposalStatus> = new Set(["approved", "queued", "executing", "executed"]);

export const CLOCK_SKEW_MS = 5 * 60_000;
const HOUR_MS = 3_600_000;

export interface HistoryEntry {
  proposalId: string;
  intentKey: string;
  status: ProposalStatus;
  /** Attribution only (display); the rate cap is keyed on requester + channel (F-06). */
  agentKey: string;
  requesterAccountId: string;
  channel: string;
  /** When the entry reached its status (approval or execution time for counted statuses). */
  at: Date;
}

export interface ApprovalRecord {
  approverAccountId: string;
  decision: "approve" | "reject";
  payloadHash: string;
}

/** Fields whose value is a list: order, spacing and repeats don't change what is asked for (F-18). */
const LIST_FIELDS: ReadonlySet<string> = new Set(["labels", "fixVersions"]);

function editValue(field: string, v: unknown): unknown {
  if (LIST_FIELDS.has(field)) {
    const items = typeof v === "string" ? v.split(",") : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null;
    if (items) return [...new Set(items.map((s) => s.trim()).filter(Boolean))].sort();
  }
  return typeof v === "string" ? v.trim() : v ?? null;
}

/** Canonical "what this proposal wants", independent of wording, issue order, status case and list formatting. */
export function intentKey(d: PolicyDraft): string {
  const field = (d.field ?? "").trim();
  const value =
    d.opType === "transition" ? (d.targetStatus ?? "").trim().toLowerCase()
    : d.opType === "edit_field" ? { field, value: editValue(field, d.value) }
    : d.opType === "comment" ? sha256Hex((d.commentBody ?? "").normalize("NFC").trim())
    : (d.versionName ?? "").trim();
  return sha256Hex(canonical({ op: d.opType, project: d.projectKey, targets: [...(d.issueKeys ?? [])].sort(), value }));
}

/** Whose budget the rate cap spends: the signed-in requester on one channel, never a caller-supplied id. */
export interface RateCapKey {
  proposalId: string;
  requesterAccountId: string;
  channel: string;
}

/** What counts against the cap just before a run: proposals that are running or ran. */
const RAN_STATUSES: ReadonlySet<ProposalStatus> = new Set(["executing", "executed"]);

/** CS-12 → 12 (ids compare as numbers: "CS-10" sorts before "CS-9" as text). */
const idNumber = (id: string): number => Number(/(\d+)$/.exec(id)?.[1] ?? 0);

function rateCap(ctx: RateCapKey, history: HistoryEntry[], p: PolicyConfig, now: Date, counted: ReadonlySet<ProposalStatus>, what: string): Violation[] {
  const windowStart = now.getTime() - HOUR_MS;
  const t = now.getTime();
  const recent = history.filter(
    (h) => h.proposalId !== ctx.proposalId && h.requesterAccountId === ctx.requesterAccountId && h.channel === ctx.channel &&
      counted.has(h.status) && h.at.getTime() >= windowStart &&
      // Only entries that got there first count; a tie on the timestamp goes to the lower proposal id, so of two
      // runs that start together exactly one sees the other.
      (h.at.getTime() < t || (h.at.getTime() === t && idNumber(h.proposalId) < idNumber(ctx.proposalId))),
  );
  if (recent.length < p.maxExecutedPerAgentPerHour) return [];
  return [{ code: "rate_cap", message: `the requester already has ${recent.length} ${what} proposals via ${ctx.channel} in the last hour; the limit is ${p.maxExecutedPerAgentPerHour}` }];
}

/**
 * F-06: the cap again, just before a run. Only proposals that are running or ran count here (approved and
 * queued ones would hold each other back), so with a cap of N the (N+1)th run in the rolling hour is held back.
 * Call it AFTER this run has moved to "executing", with `now` = the time of that move (review R2): two runs that
 * start together then see each other, and only entries that started earlier count.
 */
export function checkRateCapAtExecution(ctx: RateCapKey, history: HistoryEntry[], p: PolicyConfig, now: Date): Violation[] {
  return rateCap(ctx, history, normalisePolicy(p), now, RAN_STATUSES, "executed");
}

export function checkHistory(
  d: PolicyDraft,
  ctx: RateCapKey & { agentKey: string },
  history: HistoryEntry[],
  p: PolicyConfig,
  now: Date,
): Violation[] {
  const v: Violation[] = rateCap(ctx, history, p, now, COUNTED_STATUSES, "approved or executed");
  const others = history.filter((h) => h.proposalId !== ctx.proposalId);

  const key = intentKey(d);
  const dupe = others.find((h) => h.intentKey === key && LIVE_STATUSES.has(h.status));
  if (dupe) v.push({ code: "duplicate_intent", message: `the same change is already ${dupe.status} as ${dupe.proposalId}` });
  return v;
}

export function checkDecision(
  proposal: { requesterAccountId: string; tier: Tier },
  actorAccountId: string,
  _decision: "approve" | "reject",
  prior: ApprovalRecord[],
): Violation[] {
  if (!actorAccountId) return [{ code: "no_actor", message: "no signed-in user" }];
  if (actorAccountId === proposal.requesterAccountId) {
    return [{ code: "sod_requester", message: "the person who asked for this change can't approve or reject it" }];
  }
  if (prior.some((a) => a.approverAccountId === actorAccountId)) {
    return [{ code: "already_decided", message: "you already decided on this proposal" }];
  }
  return [];
}

export const APPROVALS_NEEDED: Record<Tier, number> = { auto: 0, one: 1, two: 2, blocked: Number.POSITIVE_INFINITY };

export function approvalState(
  proposal: { requesterAccountId: string; tier: Tier },
  approvals: ApprovalRecord[],
  currentPayloadHash: string,
) {
  const needed = APPROVALS_NEEDED[proposal.tier];
  const valid = approvals.filter((a) => a.approverAccountId !== proposal.requesterAccountId);
  const bound = valid.filter((a) => a.payloadHash === currentPayloadHash);
  const approvers = new Set(bound.filter((a) => a.decision === "approve").map((a) => a.approverAccountId));
  const rejected = bound.some((a) => a.decision === "reject");
  const staleApprovals = valid.filter((a) => a.payloadHash !== currentPayloadHash).length;
  return {
    needed,
    approvals: approvers.size,
    approvers: [...approvers],
    rejected,
    staleApprovals,
    satisfied: !rejected && proposal.tier !== "blocked" && approvers.size >= needed,
  };
}

export function expiresAtFor(createdAt: Date, p: PolicyConfig): Date {
  return new Date(createdAt.getTime() + p.ttlHours * HOUR_MS);
}

export function checkTiming(createdAt: Date, expiresAt: Date, now: Date): Violation[] {
  if (createdAt.getTime() - now.getTime() > CLOCK_SKEW_MS) return [{ code: "clock_skew", message: "the proposal is dated in the future" }];
  if (now.getTime() >= expiresAt.getTime()) return [{ code: "expired", message: `the proposal expired at ${expiresAt.toISOString()}` }];
  return [];
}

export interface PolicyVersionRecord {
  policy: PolicyConfig;
  hash: string;
  editorAccountId: string;
  at: string;
}

/** Validate an edit and produce the next version. Throws PolicyConfigError if unsafe. */
export function nextPolicyVersion(
  current: PolicyConfig,
  changes: Parameters<typeof mergePolicy>[0],
  editorAccountId: string,
  now: Date,
): PolicyVersionRecord {
  // F-16: the stored version is read through normalisePolicy, so a malformed setting or a stray key saved
  // before validation existed doesn't block saving a fix; unknown keys in `changes` make mergePolicy throw.
  const base = normalisePolicy(current);
  const { version: _ignored, ...rest } = { ...base, ...changes, tiers: { ...base.tiers, ...(changes?.tiers ?? {}) } };
  const policy = mergePolicy({ ...rest, version: current.version + 1 });
  const { version: _v, ...content } = policy;
  return { policy, hash: sha256Hex(canonical(content)), editorAccountId, at: now.toISOString() };
}

/** Re-run the static policy at execution time. Stricter wins: violations block, a higher tier raises the bar. */
export function recheckAtExecution(
  d: PolicyDraft,
  recorded: { tier: Tier; policyVersion: number },
  current: PolicyConfig,
  now: Date,
): Decision {
  const fresh = evaluateStatic(d, current, now);
  if (!fresh.allowed) {
    const v = [...fresh.violations];
    if (current.version !== recorded.policyVersion) {
      v.unshift({ code: "policy_changed", message: `the policy changed (v${recorded.policyVersion} → v${current.version}) and no longer allows this` });
    }
    return decision("blocked", v);
  }
  const tier = TIER_RANK[fresh.tier] > TIER_RANK[recorded.tier] ? fresh.tier : recorded.tier;
  return decision(tier, []);
}

export function checkEvidence(cited: string[], known: ReadonlySet<string>, tier: Tier, p: PolicyConfig) {
  const unknownIds = cited.filter((id) => !known.has(id));
  const uncited = cited.length === 0 || unknownIds.length > 0;
  const violations: Violation[] =
    uncited && p.requireCitationsFor.includes(tier)
      ? [{ code: "uncited", message: `${tier}-tier proposals must cite evidence returned by get-release-readiness` }]
      : [];
  return { uncited, unknownIds, violations };
}
