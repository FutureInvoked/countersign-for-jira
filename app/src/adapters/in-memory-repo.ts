/**
 * In-memory Repo: the reference implementation of the Repo contract (test/adapters/repo.contract.ts).
 * The Forge SQL + KVS implementation (P2) must behave the same.
 */
import { DuplicateSeqError, type LedgerHead, type LedgerRecord } from "../core/ledger";
import { DEFAULT_POLICY, type PolicyConfig } from "../core/policy";
import type { HistoryEntry, PolicyVersionRecord, ProposalStatus } from "../core/policy-history";
import type { KillSwitch, Proposal } from "../core/proposal";
import type { OpDone, ProposalFilter, Repo, StoredApproval } from "./ports";

interface Row {
  p: Proposal;
  statusAt: string;
  result?: unknown;
}

export class InMemoryRepo implements Repo {
  private seq = 0;
  private rows = new Map<string, Row>();
  private approvals: StoredApproval[] = [];
  private ops = new Map<string, OpDone>();
  private policies: PolicyVersionRecord[] = [];
  private kill: KillSwitch = { on: false };
  private ledgerRows = new Map<number, LedgerRecord>();
  private head: LedgerHead | null = null;

  async nextProposalId() {
    this.seq += 1;
    return `CS-${this.seq}`;
  }

  async insertProposal(p: Proposal) {
    if (this.rows.has(p.id)) throw new Error(`proposal ${p.id} already exists`);
    this.rows.set(p.id, { p: structuredClone(p), statusAt: p.createdAt });
  }

  async getProposal(id: string) {
    const r = this.rows.get(id);
    return r ? structuredClone(r.p) : null;
  }

  async setStatus(id: string, from: ProposalStatus, to: ProposalStatus, at: string, result?: unknown) {
    const r = this.rows.get(id);
    if (!r || r.p.status !== from) return false;
    r.p.status = to;
    r.statusAt = at;
    if (result !== undefined) r.result = structuredClone(result);
    return true;
  }

  async getResult(id: string) {
    return structuredClone(this.rows.get(id)?.result);
  }

  async listProposals(f: ProposalFilter = {}) {
    const statuses = f.status === undefined ? null : new Set(Array.isArray(f.status) ? f.status : [f.status]);
    return [...this.rows.values()]
      .map((r) => r.p)
      .filter((p) => !statuses || statuses.has(p.status))
      .filter((p) => !f.channel || p.channel === f.channel)
      .filter((p) => !f.agentKey || p.agentKey === f.agentKey)
      .filter((p) => !f.issueKey || p.draft.issueKeys.includes(f.issueKey) || p.preconditions.some((c) => c.issueKey === f.issueKey))
      .filter((p) => f.projectKeys === undefined || f.projectKeys.includes(p.projectKey))
      .sort((a, b) => (a.createdAt === b.createdAt ? Number(b.id.slice(3)) - Number(a.id.slice(3)) : a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, f.limit ?? 200)
      .map((p) => structuredClone(p));
  }

  async proposalProjects() {
    return [...new Set([...this.rows.values()].map((r) => r.p.projectKey))];
  }

  async history(since: Date): Promise<HistoryEntry[]> {
    return [...this.rows.values()]
      .filter((r) => Date.parse(r.statusAt) >= since.getTime())
      .map((r) => ({ proposalId: r.p.id, intentKey: r.p.intentKey, status: r.p.status, agentKey: r.p.agentKey, requesterAccountId: r.p.requesterAccountId, channel: r.p.channel, at: new Date(r.statusAt) }));
  }

  async insertApproval(a: StoredApproval) {
    this.approvals.push(structuredClone(a));
  }

  async listApprovals(proposalId: string) {
    return this.approvals.filter((a) => a.proposalId === proposalId).map((a) => structuredClone(a));
  }

  async markOpDone(d: OpDone) {
    const k = `${d.proposalId}#${d.opIndex}`;
    if (this.ops.has(k)) return false;
    this.ops.set(k, structuredClone(d));
    return true;
  }

  async doneOps(proposalId: string) {
    return [...this.ops.values()].filter((d) => d.proposalId === proposalId && d.status !== 0).sort((a, b) => a.opIndex - b.opIndex);
  }

  async claimOp(d: Omit<OpDone, "status">) {
    const k = `${d.proposalId}#${d.opIndex}`;
    if (this.ops.has(k)) return false;
    this.ops.set(k, { ...structuredClone(d), status: 0 });
    return true;
  }

  async finishOp(proposalId: string, opIndex: number, status: number, at: string) {
    const row = this.ops.get(`${proposalId}#${opIndex}`);
    if (row) Object.assign(row, { status, at });
  }

  async releaseOp(proposalId: string, opIndex: number) {
    const k = `${proposalId}#${opIndex}`;
    if (this.ops.get(k)?.status === 0) this.ops.delete(k);
  }

  async renewLease(id: string, status: ProposalStatus, olderThan: string, at: string) {
    const r = this.rows.get(id);
    if (!r || r.p.status !== status || !(r.statusAt < olderThan)) return false;
    r.statusAt = at;
    return true;
  }

  async getPolicy(): Promise<PolicyConfig> {
    return structuredClone(this.policies.at(-1)?.policy ?? DEFAULT_POLICY);
  }

  async savePolicyVersion(rec: PolicyVersionRecord) {
    const current = await this.getPolicy();
    if (rec.policy.version !== current.version + 1) return false;
    this.policies.push(structuredClone(rec));
    return true;
  }

  async listPolicyVersions() {
    return structuredClone(this.policies);
  }

  async getKillSwitch() {
    return structuredClone(this.kill);
  }

  async setKillSwitch(k: KillSwitch) {
    this.kill = structuredClone(k);
  }

  ledger = {
    /** Latest stored row (like SQL's ORDER BY seq DESC LIMIT 1), not the anchor. */
    readHead: async (): Promise<LedgerHead | null> => {
      let top: LedgerRecord | null = null;
      for (const r of this.ledgerRows.values()) if (!top || r.seq > top.seq) top = r;
      return top ? { seq: top.seq, hash: top.hash } : null;
    },
    insert: async (r: LedgerRecord) => {
      if (this.ledgerRows.has(r.seq)) throw new DuplicateSeqError(r.seq);
      this.ledgerRows.set(r.seq, structuredClone(r));
    },
    writeHead: async (h: LedgerHead) => {
      if (!this.head || h.seq > this.head.seq) this.head = { ...h };
    },
    anchor: async () => (this.head ? { ...this.head } : null),
    hashAt: async (seq: number) => this.ledgerRows.get(seq)?.hash ?? null,
    all: async () => [...this.ledgerRows.values()].sort((a, b) => a.seq - b.seq).map((r) => structuredClone(r)),
  };
}
