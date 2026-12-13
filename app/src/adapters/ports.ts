/**
 * Ports: the only way core logic and handlers touch Jira or storage.
 * Real implementations: Forge (requestJira / Forge SQL / KVS) in P2-P4.
 * Test implementations: FakeJira + InMemoryRepo (this folder).
 *
 * Writes to Jira go through ONE method, send(op), so every write the app can make is an
 * OpCall that was hashed and approved. There is no other write path.
 */
import type { OpCall } from "../core/hash";
import type { LedgerStore } from "../core/ledger";
import type { PolicyConfig } from "../core/policy";
import type { ApprovalRecord, HistoryEntry, PolicyVersionRecord, ProposalStatus } from "../core/policy-history";
import type { Channel, KillSwitch, Proposal } from "../core/proposal";

export type StatusCategory = "new" | "indeterminate" | "done";

export interface JiraIssue {
  key: string;
  id: string;
  projectKey: string;
  summary: string;
  issueType: string;
  status: { name: string; category: StatusCategory };
  resolution: string | null;
  priority: string;
  assigneeAccountId: string | null;
  labels: string[];
  fixVersions: string[];
  flagged: boolean;
  /** inward "is blocked by" links */
  blockedBy: string[];
  updated: string;
}

export type SearchResult = JiraIssue[] & { truncated?: boolean };

export interface JiraVersion {
  id: string;
  name: string;
  projectKey: string;
  released: boolean;
  releaseDate?: string;
}

export interface JiraTransition {
  id: string;
  name: string;
  toStatus: string;
}

export const PERMISSIONS = [
  "BROWSE_PROJECTS", "EDIT_ISSUES", "TRANSITION_ISSUES", "ADD_COMMENTS", "ASSIGN_ISSUES", "ADMINISTER_PROJECTS",
  /** global Jira admin (admin page, policy, kill switch) */
  "ADMINISTER",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export interface SendResult {
  status: number;
  body?: unknown;
}

export interface JiraClient {
  getIssue(key: string): Promise<JiraIssue | null>;
  /** Issues in a fix version. `truncated` is true when the client stopped at its page limit (D2). */
  searchByFixVersion(projectKey: string, versionName: string): Promise<SearchResult>;
  listVersions(projectKey: string): Promise<JiraVersion[]>;
  getTransitions(issueKey: string): Promise<JiraTransition[]>;
  /** One comment by id (read-back receipts, A-49); null when it doesn't exist or isn't visible. */
  getComment(issueKey: string, commentId: string): Promise<{ id: string; body: unknown } | null>;
  /** Permissions of the given user (real impl: asUser for the current user only). */
  userPermissions(accountId: string, scope: { issueKey: string } | { projectKey: string }, perms: readonly Permission[]): Promise<Record<Permission, boolean>>;
  /** The only write path: execute one hashed, approved call. */
  send(op: OpCall): Promise<SendResult>;
}

export interface ProposalFilter {
  status?: ProposalStatus | ProposalStatus[];
  channel?: Channel;
  agentKey?: string;
  issueKey?: string;
  /** Only these projects (review R5: the queue filters by what the viewer can browse BEFORE the limit). */
  projectKeys?: string[];
  limit?: number;
}

export interface StoredApproval extends ApprovalRecord {
  proposalId: string;
  at: string;
  reason?: string;
}

export interface OpDone {
  proposalId: string;
  opIndex: number;
  idempotencyKey: string;
  status: number;
  at: string;
}

export interface Repo {
  nextProposalId(): Promise<string>;
  insertProposal(p: Proposal): Promise<void>;
  getProposal(id: string): Promise<Proposal | null>;
  /** Compare-and-set on status: returns false (and changes nothing) if the current status isn't `from`. */
  setStatus(id: string, from: ProposalStatus, to: ProposalStatus, at: string, result?: unknown): Promise<boolean>;
  listProposals(filter?: ProposalFilter): Promise<Proposal[]>;
  /** Every project key that has at least one proposal (for the per-project visibility check). */
  proposalProjects(): Promise<string[]>;
  /** History for rate-cap / duplicate-intent checks: every proposal touched since `since`. */
  history(since: Date): Promise<HistoryEntry[]>;
  getResult(id: string): Promise<unknown>;

  insertApproval(a: StoredApproval): Promise<void>;
  listApprovals(proposalId: string): Promise<StoredApproval[]>;

  /** Idempotency: record a completed op (unique per proposal + index); returns false if already recorded. */
  markOpDone(d: OpDone): Promise<boolean>;
  /** Completed ops only (claims that never finished are not listed). */
  doneOps(proposalId: string): Promise<OpDone[]>;
  /**
   * Claim an op BEFORE its Jira write (a row with status 0, unique per proposal + index). Returns false
   * when a row already exists: an earlier run stopped somewhere around this write.
   */
  claimOp(d: Omit<OpDone, "status">): Promise<boolean>;
  /** The claimed write got a 2xx: record its status. */
  finishOp(proposalId: string, opIndex: number, status: number, at: string): Promise<void>;
  /** Jira refused the claimed write, so nothing was written: drop the claim. */
  releaseOp(proposalId: string, opIndex: number): Promise<void>;
  /**
   * Run lease: move status_at to `at` only if the proposal is in `status` and its status_at is older
   * than `olderThan` (compare-and-set). True = this caller now owns the run.
   */
  renewLease(id: string, status: ProposalStatus, olderThan: string, at: string): Promise<boolean>;

  getPolicy(): Promise<PolicyConfig>;
  /** Accepts only version = current + 1 (compare-and-set). */
  savePolicyVersion(rec: PolicyVersionRecord): Promise<boolean>;
  listPolicyVersions(): Promise<PolicyVersionRecord[]>;

  getKillSwitch(): Promise<KillSwitch>;
  setKillSwitch(k: KillSwitch): Promise<void>;

  /**
   * readHead() = the latest stored record (what the next append chains from);
   * anchor() = the head kept OUTSIDE the ledger table (KVS), written forward-only and moved only
   * while hashAt(anchor.seq) still equals anchor.hash (core/ledger.ts advanceAnchor, F-05);
   * verification checks the chain against the anchor so a truncated or rewritten table is caught.
   * all() = every record in seq order; implementations may read it in pages (F-13).
   */
  ledger: LedgerStore & {
    all(): Promise<import("../core/ledger").LedgerRecord[]>;
  };
}
