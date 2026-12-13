/**
 * Repo on Forge SQL + KVS (docs/forge-notes.md). Must pass test/adapters/repo.contract.ts.
 *
 * Portable SQL (runs on Forge SQL's MySQL/TiDB dialect and on SQLite for the local contract run):
 *   - one statement per call, bound parameters only, no foreign keys (integrity lives in code);
 *   - timestamps are ISO-8601 UTC strings (lexicographic order = time order);
 *   - uniqueness does the concurrency work: proposal id, (proposal, approver), (proposal, op),
 *     policy version, ledger seq and id_seq.n are primary keys, so a racing writer gets a
 *     duplicate-key error instead of a silent overwrite;
 *   - ledger rows are only ever INSERTed (A-16).
 * KVS holds the kill switch and the ledger anchor (written forward-only, and only while the table
 * still holds the anchored row: core/ledger.ts advanceAnchor, F-05).
 */
import { DuplicateSeqError, type LedgerHead, type LedgerRecord } from "../core/ledger";
import { DEFAULT_POLICY, type PolicyConfig } from "../core/policy";
import type { HistoryEntry, PolicyVersionRecord, ProposalStatus } from "../core/policy-history";
import type { KillSwitch, Proposal } from "../core/proposal";
import type { OpDone, ProposalFilter, Repo, StoredApproval } from "./ports";

export interface SqlLike {
  prepare<T>(query: string): { bindParams(...args: unknown[]): { execute(): Promise<{ rows: T[] | { affectedRows: number; insertId: number } }> } };
}
export interface KvsLike {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

export const MIGRATIONS: Array<[name: string, ddl: string]> = [
  ["v001_proposal", `CREATE TABLE IF NOT EXISTS proposal (
    id VARCHAR(16) NOT NULL PRIMARY KEY, seq BIGINT NOT NULL, created_at VARCHAR(32) NOT NULL,
    status VARCHAR(16) NOT NULL, status_at VARCHAR(32) NOT NULL, channel VARCHAR(8) NOT NULL,
    agent_key VARCHAR(64) NOT NULL, project_key VARCHAR(16) NOT NULL, intent_key CHAR(64) NOT NULL,
    issue_keys TEXT NOT NULL, body MEDIUMTEXT NOT NULL, result_json MEDIUMTEXT)`],
  ["v002_proposal_idx_created", "CREATE INDEX idx_proposal_created ON proposal (created_at)"],
  ["v003_proposal_idx_status_at", "CREATE INDEX idx_proposal_status_at ON proposal (status_at)"],
  ["v004_approval", `CREATE TABLE IF NOT EXISTS approval (
    proposal_id VARCHAR(16) NOT NULL, approver VARCHAR(128) NOT NULL, decision VARCHAR(8) NOT NULL,
    payload_hash CHAR(64) NOT NULL, at VARCHAR(32) NOT NULL, reason TEXT, PRIMARY KEY (proposal_id, approver))`],
  ["v005_op_done", `CREATE TABLE IF NOT EXISTS op_done (
    proposal_id VARCHAR(16) NOT NULL, op_index INT NOT NULL, idempotency_key VARCHAR(40) NOT NULL,
    status INT NOT NULL, at VARCHAR(32) NOT NULL, PRIMARY KEY (proposal_id, op_index))`],
  ["v006_policy_version", `CREATE TABLE IF NOT EXISTS policy_version (
    version INT NOT NULL PRIMARY KEY, at VARCHAR(32) NOT NULL, editor VARCHAR(128) NOT NULL,
    policy_json MEDIUMTEXT NOT NULL, hash CHAR(64) NOT NULL)`],
  ["v007_ledger", `CREATE TABLE IF NOT EXISTS ledger (
    seq BIGINT NOT NULL PRIMARY KEY, at VARCHAR(32) NOT NULL, event VARCHAR(32) NOT NULL,
    proposal_id VARCHAR(16), actor VARCHAR(128), data_json MEDIUMTEXT NOT NULL,
    prev_hash CHAR(64) NOT NULL, hash CHAR(64) NOT NULL)`],
  ["v008_id_seq", "CREATE TABLE IF NOT EXISTS id_seq (n BIGINT NOT NULL PRIMARY KEY)"],
];

export const KVS_KEYS = { killSwitch: "countersign:killSwitch", ledgerHead: "countersign:ledgerHead" } as const;

/** F-13: ledger rows read per statement (about 371 bytes each: far below the 4 MiB SQL response limit). */
export const LEDGER_PAGE = 500;

export function isDuplicateKey(e: unknown): boolean {
  return /duplicate entry|unique constraint|primary key must be unique|ER_DUP_ENTRY/i.test(String((e as Error)?.message ?? e));
}

type Row = Record<string, unknown>;

export class ForgeSqlRepo implements Repo {
  constructor(private readonly sql: SqlLike, private readonly kvs: KvsLike) {}

  private async rows<T extends Row>(q: string, ...params: unknown[]): Promise<T[]> {
    const r = await this.sql.prepare<T>(q).bindParams(...params).execute();
    return Array.isArray(r.rows) ? r.rows : [];
  }

  private async run(q: string, ...params: unknown[]): Promise<number> {
    const r = await this.sql.prepare<Row>(q).bindParams(...params).execute();
    return Array.isArray(r.rows) ? 0 : Number(r.rows.affectedRows ?? 0);
  }

  async nextProposalId() {
    for (let i = 0; i < 10; i++) {
      const [row] = await this.rows<{ next: number }>("SELECT COALESCE(MAX(n), 0) + 1 AS next FROM id_seq");
      const n = Number(row?.next ?? 1);
      try {
        await this.run("INSERT INTO id_seq (n) VALUES (?)", n);
        return `CS-${n}`;
      } catch (e) {
        if (!isDuplicateKey(e)) throw e;
      }
    }
    throw new Error("could not allocate a proposal id");
  }

  async insertProposal(p: Proposal) {
    const { status, ...body } = p;
    await this.run(
      "INSERT INTO proposal (id, seq, created_at, status, status_at, channel, agent_key, project_key, intent_key, issue_keys, body, result_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      // F-10: agent_key VARCHAR(64), project_key VARCHAR(16). A blocked proposal is stored with whatever project key
      // the caller sent, so both are cut to fit (MySQL/TiDB refuse an over-long value; `body` keeps the full text).
      p.id, Number(p.id.slice(3)) || 0, p.createdAt, status, p.createdAt, p.channel, p.agentKey.slice(0, 64), p.projectKey.slice(0, 16), p.intentKey,
      `,${[...new Set([...p.draft.issueKeys, ...p.preconditions.map((c) => c.issueKey)])].join(",")},`, JSON.stringify(body), null,
    );
  }

  private toProposal(r: Row): Proposal {
    return { ...(JSON.parse(String(r.body)) as Omit<Proposal, "status">), status: r.status as ProposalStatus };
  }

  async getProposal(id: string) {
    const [r] = await this.rows("SELECT body, status FROM proposal WHERE id = ?", id);
    return r ? this.toProposal(r) : null;
  }

  async setStatus(id: string, from: ProposalStatus, to: ProposalStatus, at: string, result?: unknown) {
    const n = await this.run(
      "UPDATE proposal SET status = ?, status_at = ?, result_json = COALESCE(?, result_json) WHERE id = ? AND status = ?",
      to, at, result === undefined ? null : JSON.stringify(result), id, from,
    );
    return n === 1;
  }

  async getResult(id: string) {
    const [r] = await this.rows<{ result_json: string | null }>("SELECT result_json FROM proposal WHERE id = ?", id);
    return r?.result_json ? JSON.parse(r.result_json) : undefined;
  }

  async listProposals(f: ProposalFilter = {}) {
    const where: string[] = [];
    const params: unknown[] = [];
    if (f.status !== undefined) {
      const s = Array.isArray(f.status) ? f.status : [f.status];
      if (!s.length) return [];
      where.push(`status IN (${s.map(() => "?").join(", ")})`);
      params.push(...s);
    }
    if (f.channel) (where.push("channel = ?"), params.push(f.channel));
    if (f.agentKey) (where.push("agent_key = ?"), params.push(f.agentKey));
    if (f.issueKey) (where.push("issue_keys LIKE ? ESCAPE '!'"), params.push(`%,${f.issueKey.replace(/[!%_]/g, (c) => `!${c}`)},%`));
    if (f.projectKeys !== undefined) {
      if (!f.projectKeys.length) return [];
      where.push(`project_key IN (${f.projectKeys.map(() => "?").join(", ")})`);
      params.push(...f.projectKeys);
    }
    const limit = Math.max(1, Math.min(500, Math.floor(f.limit ?? 200)));
    const rows = await this.rows(
      `SELECT body, status FROM proposal ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, seq DESC LIMIT ${limit}`,
      ...params,
    );
    return rows.map((r) => this.toProposal(r));
  }

  async proposalProjects(): Promise<string[]> {
    return (await this.rows<{ project_key: string }>("SELECT DISTINCT project_key FROM proposal")).map((r) => String(r.project_key));
  }

  /**
   * F-06: the rate cap needs the requester, which has no column of its own; it is read from the stored JSON
   * (no schema migration). Only the head of `body` is fetched: JSON.stringify writes the keys in Proposal order,
   * so requesterAccountId comes within the first ~1.5 KB, and a value can't fake the key because quotes inside
   * strings are escaped. A row where it isn't found in the head is read whole.
   */
  async history(since: Date): Promise<HistoryEntry[]> {
    const rows = await this.rows<{ id: string; intent_key: string; status: string; agent_key: string; channel: string; status_at: string; head: string }>(
      "SELECT id, intent_key, status, agent_key, channel, status_at, SUBSTR(body, 1, 2048) AS head FROM proposal WHERE status_at >= ?", since.toISOString(),
    );
    const out: HistoryEntry[] = [];
    for (const r of rows) {
      const m = /"requesterAccountId":("(?:[^"\\]|\\.)*")/.exec(String(r.head));
      const requesterAccountId = m ? (JSON.parse(m[1]!) as string) : ((await this.getProposal(r.id))?.requesterAccountId ?? "");
      out.push({ proposalId: r.id, intentKey: r.intent_key, status: r.status as ProposalStatus, agentKey: r.agent_key, requesterAccountId, channel: r.channel, at: new Date(r.status_at) });
    }
    return out;
  }

  async insertApproval(a: StoredApproval) {
    await this.run(
      "INSERT INTO approval (proposal_id, approver, decision, payload_hash, at, reason) VALUES (?, ?, ?, ?, ?, ?)",
      a.proposalId, a.approverAccountId, a.decision, a.payloadHash, a.at, a.reason ?? null,
    );
  }

  async listApprovals(proposalId: string): Promise<StoredApproval[]> {
    const rows = await this.rows<{ proposal_id: string; approver: string; decision: "approve" | "reject"; payload_hash: string; at: string; reason: string | null }>(
      "SELECT proposal_id, approver, decision, payload_hash, at, reason FROM approval WHERE proposal_id = ? ORDER BY at, approver", proposalId,
    );
    return rows.map((r) => ({ proposalId: r.proposal_id, approverAccountId: r.approver, decision: r.decision, payloadHash: r.payload_hash, at: r.at, ...(r.reason ? { reason: r.reason } : {}) }));
  }

  async markOpDone(d: OpDone) {
    try {
      await this.run("INSERT INTO op_done (proposal_id, op_index, idempotency_key, status, at) VALUES (?, ?, ?, ?, ?)", d.proposalId, d.opIndex, d.idempotencyKey, d.status, d.at);
      return true;
    } catch (e) {
      if (isDuplicateKey(e)) return false;
      throw e;
    }
  }

  async doneOps(proposalId: string): Promise<OpDone[]> {
    const rows = await this.rows<{ proposal_id: string; op_index: number; idempotency_key: string; status: number; at: string }>(
      "SELECT proposal_id, op_index, idempotency_key, status, at FROM op_done WHERE proposal_id = ? AND status <> 0 ORDER BY op_index", proposalId,
    );
    return rows.map((r) => ({ proposalId: r.proposal_id, opIndex: Number(r.op_index), idempotencyKey: r.idempotency_key, status: Number(r.status), at: r.at }));
  }

  /** A claim is an op_done row with status 0, inserted before the Jira write (the primary key makes it exclusive). */
  async claimOp(d: Omit<OpDone, "status">) {
    return this.markOpDone({ ...d, status: 0 });
  }

  async finishOp(proposalId: string, opIndex: number, status: number, at: string) {
    await this.run("UPDATE op_done SET status = ?, at = ? WHERE proposal_id = ? AND op_index = ?", status, at, proposalId, opIndex);
  }

  async releaseOp(proposalId: string, opIndex: number) {
    await this.run("DELETE FROM op_done WHERE proposal_id = ? AND op_index = ? AND status = 0", proposalId, opIndex);
  }

  /** Timestamps are ISO-8601 UTC strings of one shape, so `<` on the column is time order. */
  async renewLease(id: string, status: ProposalStatus, olderThan: string, at: string) {
    return (await this.run("UPDATE proposal SET status_at = ? WHERE id = ? AND status = ? AND status_at < ?", at, id, status, olderThan)) === 1;
  }

  async getPolicy(): Promise<PolicyConfig> {
    const [r] = await this.rows<{ policy_json: string }>("SELECT policy_json FROM policy_version ORDER BY version DESC LIMIT 1");
    return r ? (JSON.parse(r.policy_json) as PolicyConfig) : structuredClone(DEFAULT_POLICY);
  }

  async savePolicyVersion(rec: PolicyVersionRecord) {
    const current = await this.getPolicy();
    if (rec.policy.version !== current.version + 1) return false;
    try {
      await this.run("INSERT INTO policy_version (version, at, editor, policy_json, hash) VALUES (?, ?, ?, ?, ?)", rec.policy.version, rec.at, rec.editorAccountId, JSON.stringify(rec.policy), rec.hash);
      return true;
    } catch (e) {
      if (isDuplicateKey(e)) return false;
      throw e;
    }
  }

  async listPolicyVersions(): Promise<PolicyVersionRecord[]> {
    const rows = await this.rows<{ at: string; editor: string; policy_json: string; hash: string }>("SELECT at, editor, policy_json, hash FROM policy_version ORDER BY version");
    return rows.map((r) => ({ policy: JSON.parse(r.policy_json) as PolicyConfig, hash: r.hash, editorAccountId: r.editor, at: r.at }));
  }

  async getKillSwitch(): Promise<KillSwitch> {
    return (await this.kvs.get<KillSwitch>(KVS_KEYS.killSwitch)) ?? { on: false };
  }

  async setKillSwitch(k: KillSwitch) {
    await this.kvs.set(KVS_KEYS.killSwitch, k);
  }

  private toLedger(r: Row): LedgerRecord {
    return {
      seq: Number(r.seq), at: String(r.at), event: r.event as LedgerRecord["event"],
      proposalId: (r.proposal_id as string | null) ?? null, actorAccountId: (r.actor as string | null) ?? null,
      data: JSON.parse(String(r.data_json)) as Record<string, unknown>, prevHash: String(r.prev_hash), hash: String(r.hash),
    };
  }

  ledger = {
    /** Latest row in SQL: what the next append chains from. */
    readHead: async (): Promise<LedgerHead | null> => {
      const [r] = await this.rows<{ seq: number; hash: string }>("SELECT seq, hash FROM ledger ORDER BY seq DESC LIMIT 1");
      return r ? { seq: Number(r.seq), hash: String(r.hash) } : null;
    },
    insert: async (rec: LedgerRecord) => {
      try {
        await this.run(
          "INSERT INTO ledger (seq, at, event, proposal_id, actor, data_json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          rec.seq, rec.at, rec.event, rec.proposalId, rec.actorAccountId, JSON.stringify(rec.data), rec.prevHash, rec.hash,
        );
      } catch (e) {
        if (isDuplicateKey(e)) throw new DuplicateSeqError(rec.seq);
        throw e;
      }
    },
    /**
     * Anchor in KVS, forward-only. KvsLike has no compare-and-set, so two concurrent appends can
     * leave the anchor one entry behind; verifyAgainstAnchor accepts an anchor behind the table
     * when the row at its seq still matches, and the next append moves it on.
     */
    writeHead: async (h: LedgerHead) => {
      const cur = await this.kvs.get<LedgerHead>(KVS_KEYS.ledgerHead);
      if (!cur || h.seq > cur.seq) await this.kvs.set(KVS_KEYS.ledgerHead, h);
    },
    /** The anchor kept outside the ledger table (catches truncation). */
    anchor: async (): Promise<LedgerHead | null> => (await this.kvs.get<LedgerHead>(KVS_KEYS.ledgerHead)) ?? null,
    hashAt: async (seq: number): Promise<string | null> => {
      const [r] = await this.rows<{ hash: string }>("SELECT hash FROM ledger WHERE seq = ?", seq);
      return r ? String(r.hash) : null;
    },
    /** Whole ledger in seq order, read LEDGER_PAGE rows per statement (F-13). */
    all: async (): Promise<LedgerRecord[]> => {
      const out: LedgerRecord[] = [];
      let after = 0;
      for (;;) {
        const page = await this.rows(
          `SELECT seq, at, event, proposal_id, actor, data_json, prev_hash, hash FROM ledger WHERE seq > ? ORDER BY seq LIMIT ${LEDGER_PAGE}`, after,
        );
        for (const r of page) out.push(this.toLedger(r));
        if (page.length < LEDGER_PAGE) return out;
        after = out.at(-1)!.seq;
      }
    },
  };
}
