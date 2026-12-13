/**
 * buildPlan: turn a policy draft into the exact Jira calls, from validated inputs only.
 *   - issue keys must match PROJ-123 before any Jira call (no path tricks);
 *   - each issue must exist; statuses map to a real transition id; values are typed and checked;
 *   - preconditions snapshot each target (updated + status) for the drift check;
 *   - the diff (before → after) is what the approver sees.
 * Planning only reads.
 *
 * executePlan: run an approved plan.
 *   - refuses if the stored ops no longer match the payload hash;
 *   - checks the kill switch before every write;
 *   - re-reads each target and skips it as stale if it changed since the proposal;
 *   - claims each op BEFORE its write and records its status after (key "<proposal>:<index>"), so a
 *     rerun never writes twice: a finished op is skipped; a claim left behind by a run that died is
 *     settled by reading Jira back, and a comment whose outcome can't be known is not sent again;
 *   - records failures per op, with no silent retries;
 *   - A-49: after each successful write, reads the target back and records a receipt
 *     (verified / false_success / unverifiable): a 2xx alone is not proof (core/receipt.ts);
 *   - after each successful issue write, sets the issue property "countersign" (attribution)
 *     and reports that write's status on the op (A-50), so a failed attribution is never silent.
 *     This is the one write outside the hashed payload: a fixed key, written only after an
 *     approved op succeeded, with content taken from the proposal and its approvals.
 * Pure orchestration over the ports: no @forge imports.
 */
import type { JiraClient, JiraIssue, OpDone } from "../adapters/ports";
import { canonical } from "./canonical";
import { ISSUE_KEY_RE, type PolicyDraft, type Violation } from "./policy";
import { payloadHash, type OpCall, type Precondition } from "./hash";
import type { DiffRow, KillSwitch, Proposal } from "./proposal";
import { summarize, verifyWrite, type Receipt, type Verification } from "./receipt";

export interface Plan {
  ops: OpCall[];
  preconditions: Precondition[];
  diff: DiffRow[];
}

export const PRIORITIES = ["Highest", "High", "Medium", "Low", "Lowest"] as const;
const ACCOUNT_ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;
const LABEL_RE = /^\S{1,255}$/;
const VERSION_ID_RE = /^\d{1,18}$/;

const isoDate = (d: Date) => d.toISOString().slice(0, 10);
const listOf = (v: unknown): string[] | null =>
  typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean)
  : Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]).map((s) => s.trim()).filter(Boolean)
  : null;

export async function buildPlan(d: PolicyDraft, jira: JiraClient, now: Date): Promise<{ plan: Plan | null; violations: Violation[] }> {
  const v: Violation[] = [];
  const bad = (code: string, message: string) => v.push({ code, message });
  const ops: OpCall[] = [];
  const preconditions: Precondition[] = [];
  const diff: DiffRow[] = [];

  if (d.opType === "release_version") {
    const versions = await jira.listVersions(d.projectKey);
    const ver = versions.find((x) => x.name === (d.versionName ?? "").trim());
    if (!ver) bad("unknown_version", `version ${JSON.stringify(d.versionName)} doesn't exist in ${d.projectKey}`);
    else if (!VERSION_ID_RE.test(ver.id)) bad("invalid_value", "unexpected version id");
    else if (ver.released) bad("already_released", `version ${ver.name} is already released`);
    else {
      ops.push({ method: "PUT", path: `/rest/api/3/version/${ver.id}`, body: { released: true, releaseDate: isoDate(now) } });
      preconditions.push({ issueKey: `version:${ver.id}`, updated: "", status: "unreleased" });
      diff.push({ issueKey: `${d.projectKey} ${ver.name}`, field: "released", before: false, after: true });
    }
    return v.length ? { plan: null, violations: v } : { plan: { ops, preconditions, diff }, violations: [] };
  }

  const keys = d.issueKeys ?? [];
  const invalid = keys.filter((k) => !ISSUE_KEY_RE.test(k));
  if (invalid.length) {
    bad("invalid_issue_key", `not issue keys: ${invalid.map((k) => JSON.stringify(k)).join(", ")}`);
    return { plan: null, violations: v };
  }

  let versionNames: Set<string> | null = null;
  for (const key of keys) {
    const issue = await jira.getIssue(key);
    if (!issue) {
      bad("unknown_issue", `${key} doesn't exist or isn't visible`);
      continue;
    }
    const pre: Precondition = { issueKey: key, updated: issue.updated, status: issue.status.name, check: d.opType === "comment" ? "exists" : "status" };
    preconditions.push(pre);

    if (d.opType === "transition") {
      const target = (d.targetStatus ?? "").trim().toLowerCase();
      if (issue.status.name.toLowerCase() === target) {
        bad("no_change", `${key} is already ${issue.status.name}`);
        continue;
      }
      const t = (await jira.getTransitions(key)).find((x) => x.toStatus.toLowerCase() === target);
      if (!t) {
        bad("no_transition", `${key} can't move to ${JSON.stringify(d.targetStatus)} from ${issue.status.name}`);
        continue;
      }
      ops.push({ method: "POST", path: `/rest/api/3/issue/${key}/transitions`, body: { transition: { id: t.id } } });
      pre.toStatus = t.toStatus; // F-19: hashed, so the approval binds where the transition leads, not only its id
      diff.push({ issueKey: key, field: "status", before: issue.status.name, after: t.toStatus });
    } else if (d.opType === "comment") {
      const text = (d.commentBody ?? "").trim();
      ops.push({
        method: "POST",
        path: `/rest/api/3/issue/${key}/comment`,
        body: { body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] } },
      });
      diff.push({ issueKey: key, field: "comment", before: null, after: text });
    } else if (d.opType === "edit_field") {
      const field = d.field ?? "";
      let fields: Record<string, unknown> | null = null;
      let before: unknown;
      let after: unknown;
      if (field === "priority") {
        if (typeof d.value !== "string" || !(PRIORITIES as readonly string[]).includes(d.value)) bad("invalid_value", `priority must be one of ${PRIORITIES.join(", ")}`);
        else [fields, before, after] = [{ priority: { name: d.value } }, issue.priority, d.value];
      } else if (field === "assignee") {
        if (typeof d.value !== "string" || (d.value !== "unassigned" && !ACCOUNT_ID_RE.test(d.value))) bad("invalid_value", "assignee must be an account id or \"unassigned\"");
        else {
          const id = d.value === "unassigned" ? null : d.value;
          [fields, before, after] = [{ assignee: id ? { accountId: id } : null }, issue.assigneeAccountId, id];
        }
      } else if (field === "labels") {
        const labels = listOf(d.value);
        if (!labels || !labels.length || labels.some((l) => !LABEL_RE.test(l))) bad("invalid_value", "labels must be words without spaces, comma-separated");
        else [fields, before, after] = [{ labels }, issue.labels, labels];
      } else if (field === "fixVersions") {
        const names = listOf(d.value);
        versionNames ??= new Set((await jira.listVersions(d.projectKey)).map((x) => x.name));
        if (!names || !names.length) bad("invalid_value", "fixVersions needs version names");
        else if (names.some((n) => !versionNames!.has(n))) bad("unknown_version", `unknown version(s): ${names.filter((n) => !versionNames!.has(n)).join(", ")}`);
        else [fields, before, after] = [{ fixVersions: names.map((name) => ({ name })) }, issue.fixVersions, names];
      } else {
        bad("field_not_allowed", `${JSON.stringify(field)} can't be edited through Countersign`);
      }
      if (fields) {
        ops.push({ method: "PUT", path: `/rest/api/3/issue/${key}`, body: { fields } });
        diff.push({ issueKey: key, field, before, after });
        Object.assign(pre, { check: "field", field, value: before ?? null });
      }
    }
  }
  return v.length ? { plan: null, violations: v } : { plan: { ops, preconditions, diff }, violations: [] };
}

/** Fields whose current value fieldValue() can read; a field check on anything else fails closed. */
const CHECKABLE_FIELDS: ReadonlySet<string> = new Set(["assignee", "priority", "labels", "fixVersions"]);

function fieldValue(i: JiraIssue, field: string): unknown {
  switch (field) {
    case "assignee": return i.assigneeAccountId;
    case "priority": return i.priority;
    case "labels": return [...i.labels].sort();
    default: return [...i.fixVersions].sort(); // fixVersions (only checkable fields reach here)
  }
}

const norm = (v: unknown) => canonical(Array.isArray(v) ? [...v].map(String).sort() : v ?? null);

/** D1: null when nothing this proposal depends on changed; otherwise a human-readable reason. */
export function driftReason(pre: Precondition, now: JiraIssue): string | null {
  const check = pre.check ?? "status";
  if (check === "exists") return null;
  if (check === "status") {
    return now.status.name === pre.status ? null : `${pre.issueKey} status changed after the proposal (was ${pre.status}, now ${now.status.name})`;
  }
  if (!CHECKABLE_FIELDS.has(pre.field ?? "")) return `${pre.issueKey} ${pre.field} can't be checked for changes, so it won't be written`;
  const cur = fieldValue(now, pre.field ?? "");
  return norm(cur) === norm(pre.value) ? null : `${pre.issueKey} ${pre.field} changed after the proposal (was ${JSON.stringify(pre.value)}, now ${JSON.stringify(cur)})`;
}

export interface ExecuteDeps {
  jira: JiraClient;
  repo: {
    doneOps(id: string): Promise<OpDone[]>;
    claimOp(d: Omit<OpDone, "status">): Promise<boolean>;
    finishOp(proposalId: string, opIndex: number, status: number, at: string): Promise<void>;
    releaseOp(proposalId: string, opIndex: number): Promise<void>;
  };
  now: () => Date;
  killSwitch: () => Promise<KillSwitch>;
  attribution: { requesterAccountId: string; agentKey: string; approvers: string[] };
}

export type OpResult = {
  index: number;
  target: string;
  result: "done" | "already_done" | "stale" | "failed";
  status?: number;
  detail?: string;
  /** A-50: the attribution property write that follows an issue write. */
  attribution?: { ok: boolean; status: number };
};

export interface ExecuteResult {
  outcome: "executed" | "stale" | "failed" | "aborted";
  ops: OpResult[];
  /** A-49: one per write made in THIS run (ops done in an earlier run were checked then). */
  receipts: Receipt[];
  verification: Verification;
  detail?: string;
  /** Why an aborted run stopped: the kill switch (the rest can run later) or a payload that no longer matches. */
  reason?: "kill_switch" | "hash_mismatch";
}

const ISSUE_TARGET = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)(\/transitions|\/comment)?$/;
const VERSION_TARGET = /^\/rest\/api\/3\/version\/(\d+)$/;

export async function executePlan(p: Proposal, deps: ExecuteDeps): Promise<ExecuteResult> {
  if (payloadHash({ opType: p.opType, ops: p.ops, preconditions: p.preconditions }) !== p.payloadHash) {
    return { outcome: "aborted", reason: "hash_mismatch", ops: [], receipts: [], verification: "none", detail: "the stored calls don't match the approved payload hash" };
  }
  const done = new Set((await deps.repo.doneOps(p.id)).map((d) => d.opIndex));
  const results: OpResult[] = [];
  const receipts: Receipt[] = [];

  for (const [index, op] of p.ops.entries()) {
    const issueKey = ISSUE_TARGET.exec(op.path)?.[1];
    const versionId = VERSION_TARGET.exec(op.path)?.[1];
    const target = issueKey ?? (versionId ? `version:${versionId}` : op.path);
    if (done.has(index)) {
      results.push({ index, target, result: "already_done" });
      continue;
    }
    if ((await deps.killSwitch()).on) {
      return { outcome: "aborted", reason: "kill_switch", ops: results, receipts, verification: summarize(receipts), detail: "Countersign was paused by an admin; no further writes" };
    }
    const pre = p.preconditions.find((c) => c.issueKey === target);
    if (!pre) {
      results.push({ index, target, result: "stale", detail: `no precondition recorded for ${target}` });
      continue;
    }
    const at = () => deps.now().toISOString();
    const claimed = await deps.repo.claimOp({ proposalId: p.id, opIndex: index, idempotencyKey: `${p.id}:${index}`, at: at() });
    if (!claimed) {
      // An earlier run claimed this op and died before recording the outcome. Ask Jira what it holds.
      const seen = await verifyWrite(op, { status: 0 }, { index, target, diff: p.diff, projectKey: p.projectKey, jira: deps.jira, at: at() });
      if (seen.verdict === "verified") {
        await deps.repo.finishOp(p.id, index, 200, at());
        results.push({ index, target, result: "done", detail: "an earlier run was interrupted; the change was found in Jira and not sent again" });
        receipts.push(seen);
        continue;
      }
      if (op.path.endsWith("/comment")) {
        // Nothing to compare a comment against: sending again could post it twice.
        results.push({ index, target, result: "failed", detail: "an earlier run was interrupted during this write; the comment may already be posted, so it was not sent again" });
        continue;
      }
      // Transitions, edits and releases: the drift check below refuses if the earlier write landed in part.
    }
    if (issueKey) {
      const now = await deps.jira.getIssue(issueKey);
      let drift = !now ? `${issueKey} no longer exists` : driftReason(pre, now);
      if (!drift && pre.toStatus !== undefined && op.path.endsWith("/transitions")) {
        // F-19: a workflow edit since approval can make the same transition id lead somewhere else.
        const id = (op.body as { transition?: { id?: unknown } } | undefined)?.transition?.id;
        const t = (await deps.jira.getTransitions(issueKey)).find((x) => x.id === id);
        if (!t || t.toStatus.toLowerCase() !== pre.toStatus.toLowerCase()) {
          drift = `${issueKey}: transition ${String(id)} no longer leads to ${pre.toStatus}${t ? ` (now ${t.toStatus})` : ""}`;
        }
      }
      if (drift) {
        await deps.repo.releaseOp(p.id, index); // nothing will be written for this op
        results.push({ index, target, result: "stale", detail: drift });
        continue;
      }
    } else if (versionId) {
      const ver = (await deps.jira.listVersions(p.projectKey)).find((x) => x.id === versionId);
      if (!ver || ver.released) {
        await deps.repo.releaseOp(p.id, index);
        results.push({ index, target, result: "stale", detail: `version ${versionId} ${ver ? "was already released" : "is gone"}` });
        continue;
      }
    }

    const r = await deps.jira.send(op);
    if (r.status < 200 || r.status >= 300) {
      await deps.repo.releaseOp(p.id, index); // refused: nothing was written, so the claim goes
      results.push({ index, target, result: "failed", status: r.status, detail: JSON.stringify(r.body ?? null).slice(0, 300) });
      continue;
    }
    await deps.repo.finishOp(p.id, index, r.status, at());
    const opResult: OpResult = { index, target, result: "done", status: r.status };
    results.push(opResult);
    receipts.push(await verifyWrite(op, r, { index, target, diff: p.diff, projectKey: p.projectKey, jira: deps.jira, at: deps.now().toISOString() }));

    if (issueKey) {
      const a = await deps.jira.send({
        method: "PUT",
        path: `/rest/api/3/issue/${issueKey}/properties/countersign`,
        body: {
          lastProposal: p.id,
          requester: deps.attribution.requesterAccountId,
          agent: deps.attribution.agentKey,
          approvers: deps.attribution.approvers,
          payloadHash: p.payloadHash,
          at: deps.now().toISOString(),
        },
      });
      opResult.attribution = { ok: a.status >= 200 && a.status < 300, status: a.status };
    }
  }
  const outcome = results.some((r) => r.result === "failed") ? "failed" : results.some((r) => r.result === "stale") ? "stale" : "executed";
  return { outcome, ops: results, receipts, verification: summarize(receipts) };
}
