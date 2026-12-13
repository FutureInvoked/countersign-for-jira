/**
 * Read-back receipts (A-49): a 2xx from Jira says the request was accepted, not that the
 * approved change is what Jira now holds. A workflow post-function, an automation rule or a
 * silently dropped field can leave the issue different from what the approvers signed.
 *
 * After each successful write the executor reads the target back and records one receipt:
 *   verified       the read-back shows exactly the approved value;
 *   false_success  Jira said yes, but the read-back shows something else (expected vs actual);
 *   unverifiable   the read-back failed or the response gave nothing to check against.
 *                  Never counted as verified.
 *
 * Expectations come from the hashed ops (fields, version) or from the approved diff
 * (transition target status), never from the agent's text.
 *
 * Limit: a receipt proves what Jira held at read-back time, a moment after the write.
 * A rule that changes the issue later is outside it (stated in the README).
 * Pure orchestration over the JiraClient port: no @forge imports.
 */
import type { JiraClient, JiraIssue, SendResult } from "../adapters/ports";
import { canonical } from "./canonical";
import type { OpCall } from "./hash";
import type { DiffRow } from "./proposal";

export type Verdict = "verified" | "false_success" | "unverifiable";
export type Verification = Verdict | "none";

export interface Receipt {
  index: number;
  target: string;
  verdict: Verdict;
  field?: string;
  expected?: unknown;
  actual?: unknown;
  detail?: string;
  at: string;
}

type Check = Omit<Receipt, "index" | "target" | "at">;

const ISSUE_PUT = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)$/;
const ISSUE_TRANSITION = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)\/transitions$/;
const ISSUE_COMMENT = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)\/comment$/;
const VERSION_PUT = /^\/rest\/api\/3\/version\/(\d+)$/;
const COMMENT_ID_RE = /^\d{1,18}$/;

/** Sorted string lists, so label/version order never counts as a difference. */
const norm = (v: unknown) => canonical(Array.isArray(v) ? [...v].map(String).sort() : v ?? null);
const sortedList = (v: unknown[]) => [...v].map(String).sort();

/** Plain text of an Atlassian Document Format node (what the approver saw in the diff). */
export function adfText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const n = node as { type?: string; text?: unknown; content?: unknown[] };
  if (n.type === "text" && typeof n.text === "string") return n.text;
  const parts = Array.isArray(n.content) ? n.content.map(adfText) : [];
  return parts.join(n.type === "doc" ? "\n" : "");
}

function compare(field: string, key: string, expected: unknown, actual: unknown): Check {
  return norm(expected) === norm(actual)
    ? { verdict: "verified", field, expected, actual }
    : { verdict: "false_success", field, expected, actual, detail: `Jira accepted the write, but ${key} ${field} is ${show(actual)}, expected ${show(expected)}` };
}

const show = (v: unknown) => (v === null || v === undefined ? "empty" : Array.isArray(v) ? (v.length ? v.join(", ") : "empty") : String(v));

/** The value Countersign reads back for a field it can write. */
function readField(i: JiraIssue, field: string): unknown {
  switch (field) {
    case "assignee": return i.assigneeAccountId;
    case "priority": return i.priority;
    case "labels": return sortedList(i.labels);
    case "fixVersions": return sortedList(i.fixVersions);
    default: return undefined;
  }
}

/** The value a hashed PUT body sets, in the same shape readField returns. */
function expectedField(field: string, v: unknown): { ok: true; value: unknown } | { ok: false } {
  switch (field) {
    case "assignee": return { ok: true, value: (v as { accountId?: string } | null)?.accountId ?? null };
    case "priority": return { ok: true, value: (v as { name?: string } | null)?.name ?? null };
    case "labels": return Array.isArray(v) ? { ok: true, value: sortedList(v) } : { ok: false };
    case "fixVersions": return Array.isArray(v) ? { ok: true, value: sortedList(v.map((x: { name?: string }) => x?.name)) } : { ok: false };
    default: return { ok: false };
  }
}

/** Issue writes (transition, field edit, comment). Releases are read back in verifyWrite. */
async function check(op: OpCall, res: SendResult, diff: DiffRow[], jira: JiraClient): Promise<Check> {
  let m: RegExpExecArray | null;

  if ((m = ISSUE_TRANSITION.exec(op.path))) {
    const key = m[1]!;
    const row = diff.find((d) => d.issueKey === key && d.field === "status");
    if (!row || typeof row.after !== "string") return { verdict: "unverifiable", field: "status", detail: `no approved target status recorded for ${key}` };
    const now = await jira.getIssue(key);
    if (!now) return { verdict: "unverifiable", field: "status", expected: row.after, detail: `${key} couldn't be read back after the write` };
    return compare("status", key, row.after, now.status.name);
  }

  if ((m = ISSUE_PUT.exec(op.path))) {
    const key = m[1]!;
    const fields = Object.entries(((op.body ?? {}) as { fields?: Record<string, unknown> }).fields ?? {});
    if (fields.length !== 1) return { verdict: "unverifiable", detail: `expected one field in the write to ${key}, found ${fields.length}` };
    const [field, raw] = fields[0]!;
    const exp = expectedField(field, raw);
    if (!exp.ok) return { verdict: "unverifiable", field, detail: `${field} can't be read back` };
    const now = await jira.getIssue(key);
    if (!now) return { verdict: "unverifiable", field, expected: exp.value, detail: `${key} couldn't be read back after the write` };
    return compare(field, key, exp.value, readField(now, field));
  }

  if ((m = ISSUE_COMMENT.exec(op.path))) {
    const key = m[1]!;
    const expected = adfText((op.body as { body?: unknown } | undefined)?.body);
    const id = (res.body as { id?: unknown } | undefined)?.id;
    const cid = typeof id === "number" ? String(id) : id;
    if (typeof cid !== "string" || !COMMENT_ID_RE.test(cid)) {
      return { verdict: "unverifiable", field: "comment", expected, detail: `Jira didn't return a comment id for ${key}, so the comment can't be read back` };
    }
    const c = await jira.getComment(key, cid);
    if (!c) return { verdict: "false_success", field: "comment", expected, actual: null, detail: `Jira accepted the comment on ${key}, but comment ${cid} was not found afterwards` };
    return compare("comment", key, expected, adfText(c.body));
  }

  return { verdict: "unverifiable", detail: "Countersign doesn't know how to read this write back" };
}

/** Read one successful write back. Never throws: a failed read is an unverifiable receipt. */
export async function verifyWrite(
  op: OpCall,
  res: SendResult,
  ctx: { index: number; target: string; diff: DiffRow[]; projectKey: string; jira: JiraClient; at: string },
): Promise<Receipt> {
  const base = { index: ctx.index, target: ctx.target, at: ctx.at };
  try {
    const v = VERSION_PUT.exec(op.path);
    if (v) {
      const want = (op.body as { released?: unknown } | undefined)?.released;
      if (typeof want !== "boolean") return { ...base, verdict: "unverifiable", field: "released", detail: "the write didn't set released" };
      const ver = (await ctx.jira.listVersions(ctx.projectKey)).find((x) => x.id === v[1]);
      if (!ver) return { ...base, verdict: "unverifiable", field: "released", expected: want, detail: `version ${v[1]} couldn't be read back after the write` };
      return { ...base, ...compare("released", `${ctx.projectKey} ${ver.name}`, want, ver.released) };
    }
    return { ...base, ...(await check(op, res, ctx.diff, ctx.jira)) };
  } catch (e) {
    return { ...base, verdict: "unverifiable", detail: `read-back failed: ${String((e as Error)?.message ?? e).slice(0, 200)}` };
  }
}

/** One word for a run: any false_success wins, then unverifiable; no receipts is "none". */
export function summarize(receipts: readonly Receipt[]): Verification {
  if (!receipts.length) return "none";
  if (receipts.some((r) => r.verdict === "false_success")) return "false_success";
  if (receipts.some((r) => r.verdict === "unverifiable")) return "unverifiable";
  return "verified";
}

/** Compact form for ledger entries (hashed, so kept small). */
const LEDGER_TEXT_MAX = 300;
const clip = (v: unknown): unknown => (typeof v === "string" && v.length > LEDGER_TEXT_MAX ? `${v.slice(0, LEDGER_TEXT_MAX - 1)}…` : v ?? null);

export const ledgerReceipts = (rs: readonly Receipt[]) =>
  rs.map((r) => ({ i: r.index, t: r.target, v: r.verdict, ...(r.field ? { f: r.field } : {}), ...(r.verdict === "verified" ? {} : { expected: clip(r.expected), actual: clip(r.actual) }) }));

/**
 * One sentence (with a leading space) for whoever asks about a finished proposal: the agent's
 * status action and the UI. Empty when there is nothing to add. `result` is the stored run result.
 */
export function readBackNote(result: unknown): string {
  const r = result as { verification?: Verification; receipts?: Receipt[] } | null | undefined;
  if (!r || !Array.isArray(r.receipts)) return "";
  const bad = r.receipts.filter((x) => x.verdict === "false_success");
  if (r.verification === "false_success" && bad.length) {
    const where = bad.map((x) => x.target).join(", ");
    return ` Warning: Jira accepted the write, but it didn't stick on ${where}. ${bad.map((x) => x.detail).filter(Boolean).join("; ")}. Check the issue before relying on it.`;
  }
  if (r.verification === "unverifiable") return " Countersign couldn't read every change back, so part of it is unconfirmed.";
  if (r.verification === "verified") return ` Read back from Jira: ${r.receipts.length === 1 ? "the change is" : `all ${r.receipts.length} changes are`} in place.`;
  return "";
}

/** The receipts part of a stored run result, or undefined when it has none (older runs, aborts). */
export function readBackOf(result: unknown): { verification: Verification; receipts: Receipt[] } | undefined {
  const r = result as { verification?: unknown; receipts?: unknown } | null | undefined;
  if (!r || !Array.isArray(r.receipts) || typeof r.verification !== "string") return undefined;
  if (!["verified", "false_success", "unverifiable", "none"].includes(r.verification)) return undefined;
  return { verification: r.verification as Verification, receipts: r.receipts as Receipt[] };
}
