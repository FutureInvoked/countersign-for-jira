/** Resolver calls from the UI (UI Kit → @forge/bridge invoke → src/app/handlers resolvers). */
import { invoke as rawInvoke } from "@forge/bridge";
import type { VerifyResult } from "../core/ledger";
import type { PolicyConfig } from "../core/policy";
import type { ProposalStatus } from "../core/policy-history";
import type { QueueRow } from "./view-model";

/** invoke() may wrap the body as { body, metadata }; always hand the screens the body. */
export function unwrap<T>(r: unknown): T {
  return (r && typeof r === "object" && "body" in r && Object.keys(r).every((k) => k === "body" || k === "metadata") ? (r as { body: T }).body : r) as T;
}
const invoke = async <T,>(name: string, payload?: Record<string, unknown>): Promise<T> => unwrap<T>(await rawInvoke(name, payload));

export type Reply = { ok: boolean; message: string; status?: ProposalStatus; codes?: string[] };

export const api = {
  queue: (filter: { status?: ProposalStatus[]; issueKey?: string } = {}) => invoke<QueueRow[]>("queue", filter),
  approve: (proposalId: string, reason: string) => invoke<Reply>("approve", { proposalId, reason }),
  reject: (proposalId: string, reason: string) => invoke<Reply>("reject", { proposalId, reason }),
  verifyLedger: () => invoke<VerifyResult & { head: unknown }>("verifyLedger"),
  exportLedger: () => invoke<{ ok: boolean; message?: string; jsonl?: string; head?: { seq: number; hash: string } | null }>("exportLedger"),
  policy: () => invoke<{ policy: PolicyConfig; killSwitch: { on: boolean; byAccountId?: string; at?: string }; isAdmin: boolean }>("policyView"),
  savePolicy: (changes: Record<string, unknown>) => invoke<Reply>("savePolicy", { changes }),
  setKillSwitch: (on: boolean) => invoke<Reply>("setKillSwitch", { on }),
};
