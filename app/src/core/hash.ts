/**
 * Hashes. An approval is bound to `payloadHash`: it covers exactly what will run
 * (op type, the concrete Jira calls, and the precondition snapshot of every target issue).
 * The agent's free-text reason and its evidence citations are shown to the approver but
 * are NOT part of the payload: changing the words can't change what executes, and a
 * change to what executes always invalidates earlier approvals.
 *
 * Pure: node:crypto only, no @forge imports.
 */
import { createHash } from "node:crypto";
import { canonical } from "./canonical";

export const PAYLOAD_DOMAIN = "countersign-proposal-v1";

export interface OpCall {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  body?: unknown;
}

/**
 * What a proposal depends on, snapshotted at proposal time and part of the payload hash.
 * D1 (found on the site): drift is judged on these, not on the issue's `updated` timestamp, so two
 * proposals on one issue can both run and an unrelated hand edit doesn't block a change.
 *   check "status": the issue's status must be unchanged (transitions)
 *   check "field":  the edited field's value must still equal `value` (edits)
 *   check "exists": the issue must still exist (comments)
 * `updated` is kept for the record only.
 * F-19: a transition also records `toStatus`, the status the approver saw it lead to; at execution the hashed
 * transition id must still lead there. Proposals stored before the field existed have none and run as before.
 */
export interface Precondition {
  issueKey: string;
  updated: string;
  status: string;
  check?: "status" | "field" | "exists";
  field?: string;
  value?: unknown;
  toStatus?: string;
}

export interface PayloadParts {
  opType: string;
  ops: OpCall[];
  preconditions: Precondition[];
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** sha256 over the domain tag + canonical(opType, ops, preconditions). Extra fields are ignored. */
export function payloadHash(p: PayloadParts): string {
  return sha256Hex(`${PAYLOAD_DOMAIN}\u001e${canonical({ opType: p.opType, ops: p.ops, preconditions: p.preconditions })}`);
}
