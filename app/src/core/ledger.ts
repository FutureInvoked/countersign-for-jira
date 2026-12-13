/**
 * Append-only, hash-chained ledger.
 *
 * Each record: { seq, at, event, proposalId, actorAccountId, data, prevHash, hash }
 *   hash     = sha256("countersign-ledger-v1" ␞ canonical(record without hash))
 *   prevHash = hash of seq-1 (GENESIS = 64 zeros for seq 1)
 * A separate anchor {seq, hash} (KVS, outside the ledger table) catches truncation of the tail.
 * Editing, deleting, reordering or inserting any record breaks verification at that point.
 *
 * F-05: the anchor never follows the table. An append (and the hourly re-anchor in housekeeping)
 * moves it only while the stored row at anchor.seq still has anchor.hash; otherwise the event is
 * still recorded but the anchor stays put, so Verify keeps reporting the break.
 *
 * Limit (stated in the README): whoever can rewrite every row AND the anchor can forge a
 * new chain. Rows appended after the anchor (normally none, at most a few after a lost or
 * raced anchor write) are not covered until the next append anchors them. Exported head hashes
 * kept outside Forge are the second anchor.
 *
 * Ported from reference/paypal-cashdesk/audit.py. Pure: no @forge imports.
 */
import { canonical } from "./canonical";
import { sha256Hex } from "./hash";

export const GENESIS = "0".repeat(64);
export const LEDGER_DOMAIN = "countersign-ledger-v1";

export const LEDGER_EVENTS = [
  "proposed", "policy_blocked", "approved", "rejected", "expired", "queued",
  "executed", "failed", "stale", "policy_changed", "kill_switch",
  /** A-49: Jira accepted a write but the read-back shows something else. */
  "false_success",
  /** A run stopped part-way (kill switch): lists what it had already written; the rest is re-queued. */
  "aborted",
] as const;
export type LedgerEvent = (typeof LEDGER_EVENTS)[number];

export interface LedgerInput {
  at: string;
  event: LedgerEvent;
  proposalId: string | null;
  actorAccountId: string | null;
  data: Record<string, unknown>;
}

export interface LedgerRecord extends LedgerInput {
  seq: number;
  prevHash: string;
  hash: string;
}

export interface LedgerHead {
  seq: number;
  hash: string;
}

export interface VerifyResult {
  ok: boolean;
  count: number;
  headHash: string | null;
  firstBadSeq?: number;
  error?: string;
  /** verifyAgainstAnchor only: entries after the anchor that the chain covers but the anchor does not yet. */
  unanchored?: number;
}

/**
 * Storage port. Deliberately has NO update and NO delete (A-16).
 * readHead() = the latest STORED record (what the next append chains from).
 * insert() must throw DuplicateSeqError when seq is taken (seq is the PRIMARY KEY).
 * anchor() = the head kept OUTSIDE the record store; writeHead() moves it, forward only
 *   (ignore a head with a lower seq). Callers go through advanceAnchor(), never writeHead() directly.
 * hashAt(seq) = the stored hash of the record at seq, or null if there is none.
 */
export interface LedgerStore {
  readHead(): Promise<LedgerHead | null>;
  insert(record: LedgerRecord): Promise<void>;
  writeHead(head: LedgerHead): Promise<void>;
  anchor(): Promise<LedgerHead | null>;
  hashAt(seq: number): Promise<string | null>;
}

export class DuplicateSeqError extends Error {
  constructor(public readonly seq: number) {
    super(`ledger seq ${seq} already exists`);
    this.name = "DuplicateSeqError";
  }
}

const SECRET_KEY = /(token|secret|password|authorization|api[_-]?key|cookie)/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

export function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) ? "[REDACTED]" : redact(x)]));
  }
  return v;
}

export function recordHash(r: Omit<LedgerRecord, "hash"> & { hash?: string }): string {
  const { hash: _drop, ...rest } = r;
  return sha256Hex(`${LEDGER_DOMAIN}\u001e${canonical(rest)}`);
}

export function buildNext(prev: LedgerHead | null, input: LedgerInput): LedgerRecord {
  if (!(LEDGER_EVENTS as readonly string[]).includes(input.event)) throw new Error(`unknown ledger event ${JSON.stringify(input.event)}`);
  if (!ISO_RE.test(input.at) || !Number.isFinite(Date.parse(input.at))) throw new Error(`ledger time must be ISO 8601 with an offset, got ${JSON.stringify(input.at)}`);
  const base = {
    seq: prev ? prev.seq + 1 : 1,
    at: input.at,
    event: input.event,
    proposalId: input.proposalId ?? null,
    actorAccountId: input.actorAccountId ?? null,
    data: redact(input.data ?? {}) as Record<string, unknown>,
    prevHash: prev ? prev.hash : GENESIS,
  };
  return { ...base, hash: recordHash(base) };
}

/** Records must be in file/seq order as stored; reordering is itself a failure. */
export function verifyChain(records: LedgerRecord[], head?: LedgerHead | null): VerifyResult {
  let prev = GENESIS;
  let count = 0;
  for (const [i, r] of records.entries()) {
    const n = i + 1;
    const fail = (error: string): VerifyResult => ({ ok: false, count, headHash: count ? prev : null, firstBadSeq: n, error });
    if (!r || typeof r !== "object") return fail(`record ${n} is not an object`);
    if (r.seq !== n) return fail(`position ${n} holds seq ${String(r.seq)} (deleted, inserted or reordered)`);
    if (r.prevHash !== prev) return fail(`seq ${n}: prevHash does not link to seq ${n - 1}`);
    let h: string;
    try {
      h = recordHash(r);
    } catch (e) {
      return fail(`seq ${n}: ${(e as Error).message}`);
    }
    if (r.hash !== h) return fail(`seq ${n}: hash does not match its content`);
    prev = r.hash;
    count = n;
  }
  const headHash = count ? prev : null;
  if (head) {
    if (head.seq !== count || head.hash !== headHash) {
      return { ok: false, count, headHash, firstBadSeq: count + 1, error: `head says seq ${head.seq}, the ledger ends at seq ${count}${head.seq > count ? " (truncated?)" : ""}` };
    }
  }
  return { ok: true, count, headHash };
}

/**
 * Strict chain check, then the anchor rule used inside the app:
 *   - anchor ahead of the chain → truncated (broken);
 *   - the record at anchor.seq does not carry anchor.hash → rewritten (broken at anchor.seq);
 *   - anchor behind the chain, record at anchor.seq matches → intact up to the anchor, with
 *     `unanchored` newer entries (a lost or raced anchor write; the next append anchors them).
 * Accepting an anchor that is behind never masks truncation: deleting anchored rows leaves the
 * anchor ahead of the table or at a row with another hash, and advanceAnchor() then refuses to
 * move it, so the break is reported for good. The offline tool keeps verifyChain's strict head check.
 */
export function verifyAgainstAnchor(records: LedgerRecord[], anchor: LedgerHead | null): VerifyResult {
  const chain = verifyChain(records);
  if (!chain.ok || !anchor) return chain;
  const { count, headHash } = chain;
  if (anchor.seq > count) {
    return { ok: false, count, headHash, firstBadSeq: count + 1, error: `the anchor says seq ${anchor.seq}, the ledger ends at seq ${count} (truncated?)` };
  }
  if (anchor.seq < 1 || records[anchor.seq - 1]!.hash !== anchor.hash) {
    return { ok: false, count, headHash, firstBadSeq: anchor.seq, error: `seq ${anchor.seq} does not match the anchor (the ledger was rewritten up to here)` };
  }
  return anchor.seq < count ? { ...chain, unanchored: count - anchor.seq } : chain;
}

/**
 * Move the anchor to `to`, but only while the stored chain still contains the current anchor
 * (the record at anchor.seq has anchor.hash). Returns false when the anchor was left where it is.
 * An anchor one or more entries behind the table is fine (insert succeeded, anchor write did not).
 */
export async function advanceAnchor(store: LedgerStore, to: LedgerHead): Promise<boolean> {
  const anchor = await store.anchor();
  if (anchor) {
    if (to.seq <= anchor.seq) return false;
    if ((await store.hashAt(anchor.seq)) !== anchor.hash) return false;
  }
  await store.writeHead(to);
  return true;
}

/**
 * Append on the stored tip. The record is always kept (events are never lost and proposals are
 * never blocked by a broken ledger), but the anchor moves only through advanceAnchor() (F-05).
 */
export async function appendWithRetry(store: LedgerStore, input: LedgerInput, maxTries = 5): Promise<LedgerRecord> {
  for (let attempt = 1; attempt <= maxTries; attempt++) {
    const head = await store.readHead();
    const rec = buildNext(head, input);
    try {
      await store.insert(rec);
    } catch (e) {
      if (e instanceof DuplicateSeqError) continue;
      throw e;
    }
    await advanceAnchor(store, { seq: rec.seq, hash: rec.hash });
    return rec;
  }
  throw new Error(`ledger append failed after ${maxTries} tries (concurrent writers)`);
}

export function toJsonl(records: LedgerRecord[]): string {
  return records.map((r) => canonical(r)).join("\n") + (records.length ? "\n" : "");
}

export function parseJsonl(text: string): LedgerRecord[] {
  return text
    .split("\n")
    .map((line, i) => ({ line: line.trim(), n: i + 1 }))
    .filter(({ line }) => line.length > 0)
    .map(({ line, n }) => {
      try {
        return JSON.parse(line) as LedgerRecord;
      } catch {
        throw new Error(`line ${n} is not valid JSON`);
      }
    });
}
