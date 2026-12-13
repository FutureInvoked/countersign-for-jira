/**
 * Everything the screens show, as pure functions (tested without the Forge UI runtime).
 * The UI Kit components in this folder only lay these values out.
 */
import type { StoredApproval } from "../adapters/ports";
import type { VerifyResult } from "../core/ledger";
import type { OpType, PolicyConfig, Tier } from "../core/policy";
import type { ProposalStatus } from "../core/policy-history";
import type { Channel, Proposal } from "../core/proposal";
import type { Receipt, Verification } from "../core/receipt";

export type LozengeAppearance = "default" | "inprogress" | "moved" | "new" | "removed" | "success";

export interface QueueRow extends Proposal {
  approvals: StoredApproval[];
  approvalCount: number;
  approvalsNeeded: number | null;
  canDecide: boolean;
  isRequester: boolean;
  /** A-49: the read-back receipts of the last run, when it wrote anything. */
  readBack?: { verification: Verification; receipts: Receipt[] };
}

const STATUS: Record<ProposalStatus, { appearance: LozengeAppearance; text: string }> = {
  pending: { appearance: "inprogress", text: "Waiting for approval" },
  approved: { appearance: "new", text: "Approved" },
  queued: { appearance: "inprogress", text: "Queued" },
  executing: { appearance: "inprogress", text: "Running" },
  executed: { appearance: "success", text: "Done" },
  rejected: { appearance: "removed", text: "Rejected" },
  expired: { appearance: "default", text: "Expired" },
  blocked: { appearance: "removed", text: "Blocked by policy" },
  failed: { appearance: "removed", text: "Failed" },
  stale: { appearance: "moved", text: "Stale: issue changed" },
};

export const statusLozenge = (s: ProposalStatus) => STATUS[s];

export const channelLabel = (c: Channel) => ({ rovo: "Rovo agent", mcp: "MCP client", ui: "Countersign UI" })[c];

export const shortHash = (h: string | null | undefined) => (h ? `${h.slice(0, 12)}…` : "none");

const keyList = (keys: string[]) => (keys.length <= 5 ? keys.join(", ") : `${keys.slice(0, 4).join(", ")} and ${keys.length - 4} more`);

export function opSummary(p: Pick<Proposal, "draft" | "projectKey">): string {
  const d = p.draft;
  switch (d.opType) {
    case "transition":
      return `Move ${keyList(d.issueKeys)} to ${d.targetStatus}`;
    case "edit_field":
      return `Set ${d.field} to ${Array.isArray(d.value) ? d.value.join(", ") : String(d.value ?? "")} on ${keyList(d.issueKeys)}`;
    case "comment":
      return `Comment on ${keyList(d.issueKeys)}`;
    case "release_version":
      return `Release ${p.projectKey} ${d.versionName}`;
  }
}

function show(v: unknown, field: string): string {
  if (v === null || v === undefined || v === "") return field === "assignee" ? "unassigned" : "none";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "none";
  return String(v);
}

export function diffRows(p: Pick<Proposal, "diff">) {
  return p.diff.map((d) => ({ issueKey: d.issueKey, field: d.field, before: show(d.before, d.field), after: show(d.after, d.field) }));
}

export function evidenceNote(r: Pick<Proposal, "evidenceIds" | "uncited">): { text: string; warn: string | null } {
  if (!r.evidenceIds.length) return { text: "No evidence cited.", warn: null };
  return {
    text: `Evidence: ${r.evidenceIds.join(", ")}`,
    warn: r.uncited ? "Some cited evidence doesn't match the issues as they are now." : null,
  };
}

export function decisionState(r: QueueRow, viewerAccountId?: string): { canApprove: boolean; canReject: boolean; reason: string | null } {
  const no = (reason: string) => ({ canApprove: false, canReject: false, reason });
  if (r.isRequester) return no("You asked for this change, so someone else must approve it.");
  if (r.status !== "pending") return no(`This proposal is ${STATUS[r.status].text.toLowerCase()}.`);
  const mine = viewerAccountId ? r.approvals.find((a) => a.approverAccountId === viewerAccountId) : undefined;
  if (mine) return no(`You already ${mine.decision === "approve" ? "approved" : "rejected"} this.`);
  if (!r.canDecide) return no("You can't decide on this proposal.");
  return { canApprove: true, canReject: true, reason: null };
}

export function approvalProgress(r: Pick<QueueRow, "approvalCount" | "approvalsNeeded">): string {
  if (r.approvalsNeeded === null) return "Cannot be approved";
  if (r.approvalsNeeded === 0) return "No approval needed";
  return `${r.approvalCount} of ${r.approvalsNeeded} approval${r.approvalsNeeded === 1 ? "" : "s"}`;
}

export function expiryText(p: Pick<Proposal, "expiresAt">, now: Date): string {
  const ms = Date.parse(p.expiresAt) - now.getTime();
  if (ms <= 0) return "expired";
  const h = Math.floor(ms / 3_600_000);
  return h >= 1 ? `expires in ${h} h` : `expires in ${Math.max(1, Math.round(ms / 60_000))} min`;
}

export function ledgerVerdict(v: VerifyResult): { appearance: "success" | "error"; title: string; body: string } {
  return v.ok
    ? { appearance: "success", title: "Ledger intact", body: `${v.count} entries. Head ${shortHash(v.headHash)}${v.unanchored ? `; the newest ${v.unanchored === 1 ? "entry is" : `${v.unanchored} entries are`} not anchored yet (the next entry anchors ${v.unanchored === 1 ? "it" : "them"})` : ""}` }
    : { appearance: "error", title: `Ledger broken at entry ${v.firstBadSeq}`, body: v.error ?? "unknown error" };
}

const OP_LABEL: Record<OpType, string> = { transition: "Change status", edit_field: "Edit a field", comment: "Comment", release_version: "Release a version" };
const TIER_LABEL: Record<Tier, string> = { auto: "Runs without approval (logged)", one: "1 approver", two: "2 approvers", blocked: "Not allowed" };

/** The rate cap counts per signed-in requester and channel (F-06), so the label says so. */
export const CAP_LABEL = "Agent changes per person per hour (each channel)";

export function policyRows(p: PolicyConfig): Array<{ label: string; value: string }> {
  return [
    ...(Object.keys(OP_LABEL) as OpType[]).map((op) => ({ label: OP_LABEL[op], value: TIER_LABEL[p.tiers[op]] })),
    { label: "Issues per proposal", value: String(p.maxIssuesPerProposal) },
    { label: "Projects", value: p.projectsInScope === "*" ? "All projects" : p.projectsInScope.join(", ") },
    { label: "Editable fields", value: p.editableFields.join(", ") },
    { label: "Allowed target statuses", value: p.allowedTargetStatuses.join(", ") },
    { label: "Proposals expire after", value: `${p.ttlHours} h` },
    { label: CAP_LABEL, value: String(p.maxExecutedPerAgentPerHour) },
    { label: "Freeze windows", value: p.freezeWindows.length ? p.freezeWindows.map((w) => `${w.label}: ${w.start} → ${w.end}`).join("; ") : "None" },
    { label: "Evidence required for", value: p.requireCitationsFor.length ? p.requireCitationsFor.map((t) => TIER_LABEL[t]).join(", ") : "Nobody (flagged only)" },
    { label: "Policy version", value: `v${p.version}` },
  ];
}

/** Admin form → changes for savePolicy. The server validates again (mergePolicy); this gives early, friendly errors. */
export function parsePolicyForm(f: Record<string, string | undefined>): { changes: Record<string, any>; errors: string[] } {
  const changes: Record<string, any> = {};
  const errors: string[] = [];
  const tiers: Record<string, string> = {};
  for (const op of Object.keys(OP_LABEL)) if (f[`tier_${op}`]) tiers[op] = f[`tier_${op}`]!;
  if (Object.keys(tiers).length) changes.tiers = tiers;
  // Same bounds as mergePolicy (core/policy.ts).
  const int = (name: string, label: string, max: number) => {
    if (f[name] === undefined || f[name] === "") return;
    const n = Number(f[name]);
    if (!Number.isInteger(n) || n < 1 || n > max) errors.push(`${label} must be a whole number from 1 to ${max}`);
    else changes[name] = n;
  };
  int("maxIssuesPerProposal", "Issues per proposal", 100);
  int("ttlHours", "Expiry hours", 720);
  int("maxExecutedPerAgentPerHour", CAP_LABEL, 1000);
  if (f.projectsInScope !== undefined && f.projectsInScope.trim() !== "") {
    const v = f.projectsInScope.trim();
    if (v === "*") changes.projectsInScope = "*";
    else {
      const keys = v.split(",").map((s) => s.trim()).filter(Boolean);
      if (keys.some((k) => !/^[A-Z][A-Z0-9_]{0,9}$/.test(k))) errors.push('Projects must be "*" or project keys like SHIP, OPS');
      else changes.projectsInScope = keys;
    }
  }
  if (f.freezeWindows !== undefined) {
    const lines = f.freezeWindows.split("\n").map((l) => l.trim()).filter(Boolean);
    const windows = [];
    for (const line of lines) {
      const parts = line.split("|").map((s) => s.trim());
      if (parts.length !== 3) {
        errors.push(`Freeze window "${line}" needs: label | start | end`);
        continue;
      }
      windows.push({ label: parts[0]!, start: parts[1]!, end: parts[2]! });
    }
    changes.freezeWindows = windows;
  }
  return { changes, errors };
}

const FALLBACK = "Something went wrong. Try again.";

/** Any failure → one short sentence for a SectionMessage (first line only, no stack, ≤ 200 chars). */
export function errorText(e: unknown): string {
  if ((e as { name?: string })?.name === "NEEDS_AUTHENTICATION_ERR" || /NEEDS_AUTHENTICATION_ERR|Authentication Required/.test(String((e as Error)?.message ?? e)))
    return "Countersign needs your OK to check your Jira permissions as you. Choose Allow access when Jira asks, then try again.";
  const raw = e instanceof Error ? e.message : typeof e === "string" ? e : "";
  const line = raw.split("\n")[0]!.trim();
  if (!line) return FALLBACK;
  if (/timed? ?out|timeout/i.test(line)) return "Jira took too long to answer. Try again.";
  if (/\b(401|403)\b|forbidden|not authori[sz]ed|permission denied/i.test(line)) return "You don't have permission to do that.";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

export type Attempt<T> = { ok: true; value: T } | { ok: false; message: string };

/** Runs a resolver call and never throws, so a failed click always shows a message instead of nothing. */
export async function attempt<T>(fn: () => Promise<T> | T): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, message: errorText(e) };
  }
}

export const panelEmptyText = (issueKey: string | undefined) =>
  issueKey ? `No agent proposals for ${issueKey}.` : "Open an issue to see the agent proposals for it.";

/** Q1: the queue fits a ~600 px page (Rovo panel open): 4 columns, approvals + channel folded into one note line. */
export const QUEUE_COLUMNS = [
  { key: "id", content: "ID" },
  { key: "what", content: "Change" },
  { key: "status", content: "Status" },
  { key: "open", content: "" },
] as const;

const OPEN_DECISION: ReadonlySet<ProposalStatus> = new Set(["pending", "approved"]);

export function queueRowView(r: QueueRow): { id: string; change: string; status: { appearance: LozengeAppearance; text: string }; note: string } {
  const who = channelLabel(r.channel);
  return {
    id: r.id,
    change: opSummary(r),
    status: statusLozenge(r.status),
    note: [
      OPEN_DECISION.has(r.status) && r.approvalsNeeded ? approvalProgress(r) : null,
      who,
      r.readBack?.verification === "false_success" ? "didn't stick in Jira" : null,
    ].filter(Boolean).join(" · "),
  };
}

const VERDICT: Record<Receipt["verdict"], { appearance: LozengeAppearance; text: string }> = {
  verified: { appearance: "success", text: "In Jira" },
  false_success: { appearance: "removed", text: "Didn't stick" },
  unverifiable: { appearance: "default", text: "Not confirmed" },
};
const SUMMARY: Record<Exclude<Verification, "none">, { appearance: LozengeAppearance; text: string }> = {
  verified: { appearance: "success", text: "Read back: all in Jira" },
  false_success: { appearance: "removed", text: "Read back: didn't stick" },
  unverifiable: { appearance: "default", text: "Read back: not all confirmed" },
};

/** A-49: what the detail page shows under "Checked in Jira after the write"; null before anything ran. */
export function readBackView(r: Pick<QueueRow, "readBack">): {
  lozenge: { appearance: LozengeAppearance; text: string };
  warn: string | null;
  rows: Array<{ target: string; field: string; verdict: { appearance: LozengeAppearance; text: string }; expected: string; actual: string; detail: string }>;
} | null {
  const rb = r.readBack;
  if (!rb || rb.verification === "none" || !rb.receipts.length) return null;
  return {
    lozenge: SUMMARY[rb.verification],
    warn: rb.verification === "false_success"
      ? "Jira accepted these writes, but reading them back shows something else (often a workflow rule or automation). The approved change is NOT what Jira holds; check the issue."
      : null,
    rows: rb.receipts.map((x) => ({
      target: x.target,
      field: x.field ?? "",
      verdict: VERDICT[x.verdict],
      expected: x.expected === undefined ? "" : show(x.expected, x.field ?? ""),
      actual: x.actual === undefined ? "" : show(x.actual, x.field ?? ""),
      detail: x.verdict === "verified" ? "" : x.detail ?? "",
    })),
  };
}
