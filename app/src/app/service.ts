/**
 * Countersign service: everything the Rovo actions, MCP tools, UI resolvers and the executor
 * consumer do, written against the ports only (so it runs with FakeJira + InMemoryRepo in tests).
 *
 * Identity always comes from the caller's context (never from inputs). Every action checks the
 * caller's own Jira permissions first, because the app later writes as the app user.
 */
import type { JiraClient, Permission, Repo } from "../adapters/ports";
import { cachedReads } from "../adapters/read-cache";
import { JIRA_PARALLEL, pool } from "./pool";
import { evidenceId, readiness, type Readiness } from "../core/evidence";
import { buildPlan, executePlan, type ExecuteResult } from "../core/executor-plan";
import { advanceAnchor, appendWithRetry, toJsonl, verifyAgainstAnchor, type LedgerEvent } from "../core/ledger";
import { evaluateStatic, ISSUE_KEY_RE, normalisePolicy, OP_WORDS, type OpType, type PolicyDraft, type Violation } from "../core/policy";
import { approvalState, checkRateCapAtExecution, nextPolicyVersion, type ProposalStatus } from "../core/policy-history";
import { canExecute, createProposal, decide, type Channel, type Proposal } from "../core/proposal";
import { ledgerReceipts, readBackNote, readBackOf } from "../core/receipt";

export interface ServiceDeps {
  jira: JiraClient;
  repo: Repo;
  now: () => Date;
  /** Push a proposal id onto the execution queue (Forge async events in production). */
  enqueue: (proposalId: string) => Promise<void>;
}

export interface ActionReply {
  message: string;
  proposal?: { id: string; status: ProposalStatus; tier: string; approvalsNeeded: number };
  violations?: Violation[];
}

const PROPOSE_PERMS: Record<OpType, (field?: string) => Permission> = {
  transition: () => "TRANSITION_ISSUES",
  edit_field: (f) => (f === "assignee" ? "ASSIGN_ISSUES" : "EDIT_ISSUES"),
  comment: () => "ADD_COMMENTS",
  release_version: () => "ADMINISTER_PROJECTS",
};
const HOUR = 3_600_000;
/**
 * How long a run owns a proposal in "executing". Longer than the consumer's 900 s limit, so a live run
 * is never taken over; a run that died is picked up once this has passed.
 */
export const EXECUTION_LEASE_MS = 16 * 60_000;
const PERM_WORDS: Record<Permission, string> = {
  BROWSE_PROJECTS: "permission to browse the project",
  TRANSITION_ISSUES: "permission to transition issues",
  EDIT_ISSUES: "permission to edit issues",
  ASSIGN_ISSUES: "permission to assign issues",
  ADD_COMMENTS: "permission to add comments",
  ADMINISTER_PROJECTS: "project admin rights",
  ADMINISTER: "Jira admin rights",
};
const SAFE = "Nothing changed in Jira.";

export const splitList = (v: unknown): string[] =>
  typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean) : [];

/** Statuses whose stored result can hold read-back receipts (a run that wrote something). */
const READ_BACK_STATUSES: ReadonlySet<ProposalStatus> = new Set(["executed", "failed", "stale"]);

/** What the person who decided is told, from where the proposal is now (another decision may have moved it first). */
export function decisionMessage(choice: "approve" | "reject", now: ProposalStatus): string {
  const ran = now === "executing" || now === "executed" || now === "failed" || now === "stale";
  if (choice === "reject") {
    if (now === "approved" || now === "queued") return "Rejected. It had just been approved, so it will be stopped before it runs.";
    if (ran) return "Rejected, but it had already started running, so the rejection came too late.";
    return "Rejected. It will never run.";
  }
  if (now === "pending") return "Approved. It needs one more approver.";
  if (now === "rejected") return "Approved, but someone rejected it at the same moment. It will never run.";
  if (now === "approved" || now === "queued") return "Approved and queued to run.";
  if (ran) return "Approved. It has already started running.";
  return `Approved, but it can no longer run (it is ${now}).`;
}

export class Countersign {
  constructor(private readonly d: ServiceDeps) {}

  private async ledger(event: LedgerEvent, proposalId: string | null, actor: string | null, data: Record<string, unknown> = {}) {
    return appendWithRetry(this.d.repo.ledger, { at: this.d.now().toISOString(), event, proposalId, actorAccountId: actor, data });
  }

  /** Does `accountId` hold `perm` on every target (issues, or the project for releases)? */
  private async allowed(accountId: string, draft: PolicyDraft): Promise<string | null> {
    const perm = PROPOSE_PERMS[draft.opType](draft.field);
    const scopes: Array<{ issueKey: string } | { projectKey: string }> = draft.opType === "release_version" ? [{ projectKey: draft.projectKey }] : draft.issueKeys.map((issueKey) => ({ issueKey }));
    // Q3: checked 5 at a time (25 sequential calls took ~5 s on the site); first refusal in key order wins.
    const results = await pool(scopes, JIRA_PARALLEL, (scope) => this.d.jira.userPermissions(accountId, scope, ["BROWSE_PROJECTS", perm]));
    const i = results.findIndex((r) => !r.BROWSE_PROJECTS || !r[perm]);
    if (i < 0) return null;
    const scope = scopes[i]!;
    return `${PERM_WORDS[perm] ?? "the needed permission"} on ${"issueKey" in scope ? scope.issueKey : scope.projectKey}`;
  }

  private async isAdmin(accountId: string) {
    return (await this.d.jira.userPermissions(accountId, { projectKey: "*" }, ["ADMINISTER"])).ADMINISTER;
  }

  async readiness(actor: string, projectKey: string, versionName: string): Promise<Readiness | ActionReply> {
    if (!actor) return { message: "No signed-in user." };
    const perm = await this.d.jira.userPermissions(actor, { projectKey }, ["BROWSE_PROJECTS"]);
    if (!perm.BROWSE_PROJECTS) return { message: `You can't see project ${projectKey}.` };
    const version = (await this.d.jira.listVersions(projectKey)).find((v) => v.name === versionName);
    if (!version) return { message: `There is no version ${versionName} in ${projectKey}.` };
    return readiness(await this.d.jira.searchByFixVersion(projectKey, versionName), versionName);
  }

  async propose(channel: Channel, requester: string, draft: PolicyDraft, evidenceIds: string[], reason: string, agentKey: string = channel): Promise<ActionReply> {
    const now = this.d.now();
    if (!requester) return { message: "Refused: no signed-in user in the request context." };
    const ks = await this.d.repo.getKillSwitch();
    if (ks.on) return { message: `Countersign is paused by an admin, so nothing was proposed. ${SAFE}`, violations: [{ code: "paused", message: "kill switch on" }] };

    // Q3: refuse over-cap proposals before any Jira call (1000 keys used to mean ~4000 sequential calls and a timeout).
    const policy = await this.d.repo.getPolicy(); // evaluateStatic and createProposal read it through normalisePolicy (F-16)
    const cap = evaluateStatic(draft, policy, now).violations.filter((v) => v.code === "cap_issues");
    if (cap.length) {
      await this.ledger("policy_blocked", null, requester, { reason: "cap_issues", opType: draft.opType, count: draft.issueKeys.length });
      return { message: `Not proposed: blocked by policy (${cap[0]!.message}). ${SAFE}`, violations: cap };
    }

    const missing = draft.issueKeys.every((k) => ISSUE_KEY_RE.test(k)) ? await this.allowed(requester, draft) : null;
    if (missing) {
      await this.ledger("policy_blocked", null, requester, { reason: "no_permission", missing, opType: draft.opType });
      return { message: `Refused: you don't have ${missing}, so Countersign won't propose it for you. ${SAFE}`, violations: [{ code: "no_permission", message: missing }] };
    }

    // Q3: read each issue (and its transitions) once, 5 at a time; buildPlan and the evidence check share the cache.
    const reads = cachedReads(this.d.jira);
    if (draft.opType !== "release_version") {
      await pool(draft.issueKeys.filter((k) => ISSUE_KEY_RE.test(k)), JIRA_PARALLEL, async (k) => {
        const issue = await reads.getIssue(k);
        if (issue && draft.opType === "transition") await reads.getTransitions(k);
      });
    }
    const { plan, violations: planViolations } = await buildPlan(draft, reads, now);
    if (!plan) {
      await this.ledger("policy_blocked", null, requester, { reason: "invalid_plan", codes: planViolations.map((v) => v.code) });
      return { message: `Refused: ${planViolations.map((v) => v.message).join("; ")}. ${SAFE}`, violations: planViolations };
    }

    const known = new Set<string>();
    if (draft.opType === "release_version" && draft.versionName) {
      for (const i of await this.d.jira.searchByFixVersion(draft.projectKey, draft.versionName)) known.add(evidenceId(i));
    } else {
      for (const k of draft.issueKeys) {
        const i = await reads.getIssue(k);
        if (i) known.add(evidenceId(i));
      }
    }

    const id = await this.d.repo.nextProposalId();
    // F-18: a pending proposal stays live for the whole TTL, so duplicate intent must look back that far.
    // (A malformed stored ttlHours falls back to 24 h here, as normalisePolicy does.)
    const ttl = typeof policy.ttlHours === "number" && policy.ttlHours > 0 && policy.ttlHours <= 720 ? policy.ttlHours : 24;
    const history = await this.d.repo.history(new Date(now.getTime() - (Math.max(ttl, 24) + 1) * HOUR));
    const { proposal } = createProposal(
      { id, now, channel, agentKey, requesterAccountId: requester, draft, ops: plan.ops, preconditions: plan.preconditions, diff: plan.diff, evidenceIds, knownEvidenceIds: known, reason: reason.slice(0, 2000) },
      policy, history, ks,
    );
    const p = proposal!;
    await this.d.repo.insertProposal(p);
    await this.ledger(p.status === "blocked" ? "policy_blocked" : "proposed", p.id, requester, {
      opType: p.opType, channel, tier: p.tier, payloadHash: p.payloadHash, policyVersion: p.policyVersion, codes: p.policyViolations.map((v) => v.code),
    });
    if (p.status === "approved") await this.queue(p, requester);
    return this.reply(await this.d.repo.getProposal(p.id) ?? p);
  }

  private async queue(p: Proposal, actor: string) {
    if (await this.d.repo.setStatus(p.id, "approved", "queued", this.d.now().toISOString())) {
      await this.ledger("queued", p.id, actor, {});
      await this.d.enqueue(p.id);
    }
  }

  private reply(p: Proposal): ActionReply {
    const needed = approvalState(p, [], p.payloadHash).needed;
    const what = `${OP_WORDS[p.opType].one} on ${p.draft.issueKeys.length ? p.draft.issueKeys.join(", ") : `${p.projectKey} ${p.draft.versionName ?? ""}`.trim()}`;
    const message =
      p.status === "blocked" ? `${p.id} is blocked by policy: ${p.policyViolations.map((v) => v.message).join("; ")}. ${SAFE}`
      : p.status === "pending" ? `Proposed ${p.id} (${what}). It needs ${needed} approval${needed === 1 ? "" : "s"} from someone other than the requester. Nothing has changed in Jira yet.`
      : `Proposed ${p.id} (${what}). Policy allows it without approval; it is queued to run and recorded in the ledger. Check get-proposal-status for the result.`;
    return { message, proposal: { id: p.id, status: p.status, tier: p.tier, approvalsNeeded: Number.isFinite(needed) ? needed : 0 }, violations: p.policyViolations.length ? p.policyViolations : undefined };
  }

  async status(actor: string, proposalId: string): Promise<ActionReply & { result?: unknown }> {
    const p = await this.d.repo.getProposal(proposalId);
    if (!p) return { message: `There is no proposal ${proposalId}.` };
    const allowedToSee = await this.d.jira.userPermissions(actor, { projectKey: p.projectKey }, ["BROWSE_PROJECTS"]);
    if (!allowedToSee.BROWSE_PROJECTS) return { message: `You can't see ${proposalId}.` };
    const approvals = await this.d.repo.listApprovals(p.id);
    const st = approvalState(p, approvals, p.payloadHash);
    const words: Record<ProposalStatus, string> = {
      pending: `waiting for approval (${st.approvals}/${st.needed})`, approved: "approved, about to be queued", queued: "approved and queued to run",
      executing: "running now", executed: "done: the change was made in Jira", failed: "failed: some calls were refused by Jira", stale: "stopped: an issue changed after it was proposed",
      rejected: "rejected", expired: "expired without enough approvals", blocked: "blocked by policy",
    };
    const result = await this.d.repo.getResult(p.id);
    return { message: `${p.id} is ${words[p.status]}.${readBackNote(result)}`, proposal: { id: p.id, status: p.status, tier: p.tier, approvalsNeeded: Number.isFinite(st.needed) ? st.needed : 0 }, result };
  }

  async decide(actor: string, proposalId: string, choice: "approve" | "reject", reason = ""): Promise<{ ok: boolean; message: string; status?: ProposalStatus; codes?: string[] }> {
    if (!actor) return { ok: false, message: "No signed-in user." };
    const p = await this.d.repo.getProposal(proposalId);
    if (!p) return { ok: false, message: `There is no proposal ${proposalId}.` };
    if (choice === "approve") {
      const missing = await this.allowed(actor, p.draft);
      if (missing) return { ok: false, message: `You can't approve this: you don't have ${missing}.`, codes: ["no_permission"] };
    } else {
      // F-04: rejecting blocks an agent's change, so it needs at least sight of the project.
      // A NEEDS_AUTHENTICATION_ERR from userPermissions propagates so Jira can ask for consent.
      const seen = await this.d.jira.userPermissions(actor, { projectKey: p.projectKey }, ["BROWSE_PROJECTS"]);
      if (!seen.BROWSE_PROJECTS) return { ok: false, message: `You can't reject this: you don't have ${PERM_WORDS.BROWSE_PROJECTS} on ${p.projectKey}.`, codes: ["no_permission"] };
    }
    const prior = await this.d.repo.listApprovals(p.id);
    const r = decide(p, actor, choice, prior, this.d.now());
    if (r.violations.length) return { ok: false, message: r.violations.map((v) => v.message).join("; "), codes: r.violations.map((v) => v.code) };
    await this.d.repo.insertApproval({ ...r.approval!, proposalId: p.id, reason: reason.slice(0, 1000) });
    // F-15: another decision may have landed between the read above and this insert. Decide the move from
    // the approvals as they are now (including this one), not from the snapshot.
    const after = await this.d.repo.listApprovals(p.id);
    const mine = after.some((a) => a.approverAccountId === actor && a.decision === choice && a.payloadHash === p.payloadHash) ? [] : [r.approval!];
    const st = approvalState(p, [...after, ...mine], p.payloadHash);
    const target: ProposalStatus = st.rejected ? "rejected" : st.satisfied ? "approved" : p.status;
    // A lost compare-and-set means another decision moved it first. Either way this decision is stored, so it is
    // always ledgered (review R1): a stored reject still stops the run (approvalState → not_approved at execution).
    const moved = target !== p.status && (await this.d.repo.setStatus(p.id, p.status, target, this.d.now().toISOString()));
    await this.ledger(choice === "approve" ? "approved" : "rejected", p.id, actor, { payloadHash: p.payloadHash, reason: reason.slice(0, 1000) });
    if (moved && target === "approved") await this.queue({ ...p, status: "approved" }, actor);
    const now = (await this.d.repo.getProposal(p.id))!.status;
    return { ok: true, message: decisionMessage(choice, now), status: now };
  }

  /**
   * Executor consumer body. Safe to call twice for the same id: one run owns a proposal at a time.
   *   queued    → this run takes it with a compare-and-set to "executing";
   *   executing → another run holds it; this one is skipped unless that run's lease has expired
   *               (it died), and then exactly one caller takes it over.
   */
  async execute(proposalId: string): Promise<ExecuteResult | { outcome: "skipped"; detail: string }> {
    const p = await this.d.repo.getProposal(proposalId);
    if (!p) return { outcome: "skipped", detail: "no such proposal" };
    if (p.status !== "queued" && p.status !== "executing") return { outcome: "skipped", detail: `status is ${p.status}` };
    const approvals = await this.d.repo.listApprovals(p.id);
    const env = { now: this.d.now(), policy: await this.d.repo.getPolicy(), killSwitch: await this.d.repo.getKillSwitch() };
    const at = env.now.toISOString();
    // 1. Own the run: queued → executing (compare-and-set), or take over a dead run whose lease has expired.
    const takeover = p.status === "executing";
    if (!takeover) {
      if (!(await this.d.repo.setStatus(p.id, "queued", "executing", at))) return { outcome: "skipped", detail: "another run took it" };
    } else {
      const expired = new Date(env.now.getTime() - EXECUTION_LEASE_MS).toISOString();
      if (!(await this.d.repo.renewLease(p.id, "executing", expired, at))) return { outcome: "skipped", detail: "another run holds it" };
    }
    // 2. Then every pre-run check, on both paths (review R4: a takeover used to skip expiry and the policy re-check).
    const back = (detail: string) => this.d.repo.setStatus(p.id, "executing", "queued", this.d.now().toISOString()).then(() => ({ outcome: "aborted" as const, ops: [], receipts: [], verification: "none" as const, detail }));
    const check = canExecute({ ...p, status: "queued" }, approvals, env);
    if (!check.ok) {
      if (check.codes.includes("kill_switch")) return back("kill switch on; left queued");
      const to: ProposalStatus = check.codes.includes("expired") ? "expired" : "blocked";
      if (await this.d.repo.setStatus(p.id, "executing", to, this.d.now().toISOString(), { codes: check.codes })) {
        const partial = takeover ? { interruptedRun: true, doneOps: (await this.d.repo.doneOps(p.id)).map((o) => o.opIndex) } : {};
        await this.ledger(to === "expired" ? "expired" : "policy_changed", p.id, null, { codes: check.codes, ...partial });
      }
      return { outcome: "aborted", ops: [], receipts: [], verification: "none", detail: check.codes.join(", ") };
    }
    // 3. F-06 rate cap, checked now that this run is "executing" (review R2: two runs starting together see each
    // other). Over the cap is a wait, not a refusal: back to queued, and the watchdog re-pushes it in ~5 minutes.
    const ctx = { proposalId: p.id, requesterAccountId: p.requesterAccountId, channel: p.channel };
    const cap = checkRateCapAtExecution(ctx, await this.d.repo.history(new Date(env.now.getTime() - HOUR)), env.policy, env.now);
    if (cap.length) return back(`rate cap reached; left queued and retried later (${cap[0]!.message})`);
    const st = approvalState(p, approvals, p.payloadHash);
    const r = await executePlan(p, {
      jira: this.d.jira, repo: this.d.repo, now: this.d.now,
      killSwitch: () => this.d.repo.getKillSwitch(),
      attribution: { requesterAccountId: p.requesterAccountId, agentKey: p.agentKey, approvers: st.approvers },
    });
    const opsForLedger = r.ops.map((o) => ({ i: o.index, t: o.target, r: o.result, s: o.status ?? null, ...(o.attribution && !o.attribution.ok ? { attribution: o.attribution.status } : {}) }));
    if (r.outcome === "aborted") {
      // Paused mid-run: record what was already written and hand the rest back to the queue (the watchdog
      // re-pushes it; it stays queued while the switch is on). A payload that no longer matches is final.
      const to: ProposalStatus = r.reason === "kill_switch" ? "queued" : "failed";
      if (await this.d.repo.setStatus(p.id, "executing", to, this.d.now().toISOString(), r)) {
        await this.ledger(to === "queued" ? "aborted" : "failed", p.id, null, { reason: r.reason ?? "aborted", ops: opsForLedger, verification: r.verification, receipts: ledgerReceipts(r.receipts) });
      }
      return r;
    }
    if (!(await this.d.repo.setStatus(p.id, "executing", r.outcome, this.d.now().toISOString(), r))) return { outcome: "skipped", detail: "another run finished it" };
    await this.ledger(r.outcome, p.id, null, {
      ops: opsForLedger,
      verification: r.verification,
      receipts: ledgerReceipts(r.receipts),
    });
    // A-49: Jira said yes but the read-back disagrees. Its own entry, so it can't hide inside "executed".
    if (r.verification === "false_success") {
      await this.ledger("false_success", p.id, null, { payloadHash: p.payloadHash, receipts: ledgerReceipts(r.receipts.filter((x) => x.verdict === "false_success")) });
    }
    return r;
  }

  async queueView(actor: string, filter: { status?: ProposalStatus[]; channel?: Channel; issueKey?: string } = {}) {
    if (!actor) return [];
    // F-04: only proposals in projects the viewer can browse; one permission call per project that has proposals.
    // Review R5: the project filter goes into the query, so the newest 100 are the newest 100 the viewer may see.
    // A NEEDS_AUTHENTICATION_ERR propagates (pool rejects on the first failure) so Jira can ask for consent.
    const projects = await this.d.repo.proposalProjects();
    const perms = await pool(projects, JIRA_PARALLEL, (projectKey) => this.d.jira.userPermissions(actor, { projectKey }, ["BROWSE_PROJECTS"]));
    const visible = projects.filter((_, i) => perms[i]!.BROWSE_PROJECTS);
    if (!visible.length) return [];
    const list = await this.d.repo.listProposals({ ...filter, projectKeys: visible, limit: 100 });
    // F-13: the per-proposal reads (approvals, result) run 5 at a time instead of one after another.
    return pool(list, JIRA_PARALLEL, async (p) => {
      const approvals = await this.d.repo.listApprovals(p.id);
      const st = approvalState(p, approvals, p.payloadHash);
      const readBack = READ_BACK_STATUSES.has(p.status) ? readBackOf(await this.d.repo.getResult(p.id)) : undefined;
      return { ...p, ...(readBack ? { readBack } : {}), approvals, approvalCount: st.approvals, approvalsNeeded: Number.isFinite(st.needed) ? st.needed : null, canDecide: p.status === "pending" && actor !== p.requesterAccountId && !approvals.some((a) => a.approverAccountId === actor), isRequester: actor === p.requesterAccountId };
    });
  }

  async setKillSwitch(actor: string, on: boolean) {
    if (!(await this.isAdmin(actor))) return { ok: false, message: "Only Jira admins can pause or resume Countersign." };
    await this.d.repo.setKillSwitch({ on, byAccountId: actor, at: this.d.now().toISOString() });
    await this.ledger("kill_switch", null, actor, { on });
    return { ok: true, message: on ? "Countersign is paused: no new proposals and no executions." : "Countersign is running again." };
  }

  async savePolicy(actor: string, changes: Parameters<typeof nextPolicyVersion>[1]) {
    if (!(await this.isAdmin(actor))) return { ok: false, message: "Only Jira admins can change the policy." };
    let rec;
    try {
      rec = nextPolicyVersion(await this.d.repo.getPolicy(), changes, actor, this.d.now());
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
    if (!(await this.d.repo.savePolicyVersion(rec))) return { ok: false, message: "The policy changed meanwhile; reload and try again." };
    await this.ledger("policy_changed", null, actor, { version: rec.policy.version, hash: rec.hash });
    return { ok: true, message: `Policy v${rec.policy.version} saved.`, version: rec.policy.version };
  }

  /** Policy screen data; isAdmin only decides what the screen shows (every admin call re-checks). */
  async policyView(actor: string) {
    // Review R3: show the policy as it is enforced (normalisePolicy), not the raw stored JSON.
    return { policy: normalisePolicy(await this.d.repo.getPolicy()), killSwitch: await this.d.repo.getKillSwitch(), isAdmin: actor ? await this.isAdmin(actor) : false };
  }

  /** Every 5 minutes (scheduled trigger, manifest `fiveMinute`; may run twice): expire stale proposals, re-anchor the ledger head forward (only onto a table that still holds the anchor). */
  async housekeeping() {
    const now = this.d.now();
    const expired: string[] = [];
    for (const p of await this.d.repo.listProposals({ status: ["pending", "approved"], limit: 500 })) {
      if (now.getTime() < Date.parse(p.expiresAt)) continue;
      if (await this.d.repo.setStatus(p.id, p.status, "expired", now.toISOString())) {
        expired.push(p.id);
        await this.ledger("expired", p.id, null, { from: p.status });
      }
    }
    // D3 (found on the site): a queue event can be lost; re-push anything stuck in "queued" for > 5 min.
    // Safe because one run owns a proposal at a time (CAS queued→executing, lease on executing, per-op claims).
    // A run that died leaves "executing" behind: re-push it once its lease has expired.
    const requeued: string[] = [];
    const stuckBefore = now.getTime() - 5 * 60_000;
    const deadBefore = now.getTime() - EXECUTION_LEASE_MS;
    for (const e of await this.d.repo.history(new Date(now.getTime() - 48 * HOUR))) {
      if ((e.status === "queued" && e.at.getTime() < stuckBefore) || (e.status === "executing" && e.at.getTime() < deadBefore)) {
        await this.d.enqueue(e.proposalId);
        requeued.push(e.proposalId);
      }
    }
    // Re-anchor on the stored tip, under the same rule as an append (F-05): only while the table
    // still holds the anchored entry, so a rewritten or truncated table is never anchored.
    const checkpoint = await this.d.repo.ledger.readHead();
    const anchored = checkpoint ? await advanceAnchor(this.d.repo.ledger, checkpoint) : false;
    return { expired, requeued, checkpoint, anchored };
  }

  async verifyLedger() {
    // Anchor first, then the rows (review R6): an append landing in between then only adds an unanchored entry,
    // instead of putting the anchor ahead of the rows read, which reads as truncation.
    const head = await this.d.repo.ledger.anchor();
    const all = await this.d.repo.ledger.all();
    return { ...verifyAgainstAnchor(all, head), head };
  }

  async exportLedger(actor: string) {
    if (!(await this.isAdmin(actor))) return { ok: false, message: "Only Jira admins can export the ledger." };
    const head = await this.d.repo.ledger.anchor();
    const all = await this.d.repo.ledger.all();
    // The offline verifier wants the head to be the last line, so entries appended after the anchor (in flight
    // during the export, normally none) are left for the next export. A table shorter than the anchor is exported
    // as it is, so the offline check reports the truncation.
    const rows = head && all.length > head.seq ? all.slice(0, head.seq) : all;
    return { ok: true, jsonl: toJsonl(rows), head };
  }
}
