/**
 * Forge-shaped entry points, built from a service so they can be tested with fakes.
 *   actions:   (payload, context) => reply        (Rovo actions; also MCP tools)
 *   resolvers: { name: ({ payload, context }) => any }   (UI Kit invoke)
 *   consumer:  (event, context) => void            (async execution queue)
 * src/index.ts wires these to the real Forge adapters (P2/P3).
 */
import type { OpType, PolicyDraft } from "../core/policy";
import type { ProposalStatus } from "../core/policy-history";
import type { Channel } from "../core/proposal";
import { splitList, type Countersign } from "./service";

type Ctx = { principal?: { accountId?: string }; accountId?: string } | undefined;
type ActionPayload = Record<string, unknown> & { context?: { jira?: { issueKey?: string; projectKey?: string }; agentId?: unknown; [k: string]: unknown } };

/** Requester identity: from the invocation context only (never from inputs). */
export function actorOf(context: Ctx): string {
  return context?.principal?.accountId ?? context?.accountId ?? "";
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const projectOf = (payload: ActionPayload, keys: string[]) => str(payload.project) || payload.context?.jira?.projectKey || (keys[0] ?? "").split("-")[0] || "";

function draftFor(op: OpType, payload: ActionPayload): PolicyDraft {
  const issueKeys = op === "release_version" ? [] : splitList(payload.issueKeys ?? payload.issueKey);
  const projectKey = projectOf(payload, issueKeys);
  switch (op) {
    case "transition":
      return { opType: op, projectKey, issueKeys, targetStatus: str(payload.toStatus) };
    case "edit_field":
      return { opType: op, projectKey, issueKeys, field: str(payload.field), value: typeof payload.value === "string" ? payload.value.trim() : payload.value };
    case "comment":
      return { opType: op, projectKey, issueKeys, commentBody: typeof payload.body === "string" ? payload.body : "" };
    case "release_version":
      return { opType: op, projectKey, issueKeys, versionName: str(payload.version) };
  }
}

/** svc(actorAccountId) builds a service for one invocation (the Jira client checks permissions as that user). */
export function makeHandlers(svc: (actorAccountId: string) => Countersign, channel: Channel = "rovo") {
  // P11 (seen on the site): Forge's context is identical for Rovo and MCP calls; only a Rovo agent's call carries
  // payload.context.agentId. So: agentId → that Rovo agent; none → an external MCP client. Attribution only;
  // identity and permissions still come from the invocation context, never from the payload.
  const agentOf = (payload: ActionPayload): string | null => {
    const a = (payload.context as { agentId?: unknown } | undefined)?.agentId;
    return typeof a === "string" && a.trim() ? a.trim().slice(0, 64) : null; // F-10: proposal.agent_key is VARCHAR(64)
  };
  const propose = (op: OpType) => async (payload: ActionPayload, context: Ctx) => {
    const agent = agentOf(payload);
    const ch: Channel = agent ? "rovo" : channel === "ui" ? "ui" : "mcp";
    return svc(actorOf(context)).propose(ch, actorOf(context), draftFor(op, payload), splitList(payload.evidenceIds), str(payload.reason), agent ?? ch);
  };

  const actions = {
    getReleaseReadiness: async (payload: ActionPayload, context: Ctx) =>
      svc(actorOf(context)).readiness(actorOf(context), projectOf(payload, []), str(payload.version)),
    getProposalStatus: async (payload: ActionPayload, context: Ctx) => svc(actorOf(context)).status(actorOf(context), str(payload.proposalId)),
    proposeTransition: propose("transition"),
    proposeEditFields: propose("edit_field"),
    proposeComment: propose("comment"),
    proposeReleaseVersion: propose("release_version"),
  };

  type R = { payload?: Record<string, unknown>; context: Ctx };
  const resolvers: Record<string, (req: R) => Promise<unknown>> = {
    queue: async ({ payload, context }) =>
      svc(actorOf(context)).queueView(actorOf(context), {
        status: Array.isArray(payload?.status) ? (payload!.status as ProposalStatus[]) : undefined,
        channel: payload?.channel as Channel | undefined,
        issueKey: typeof payload?.issueKey === "string" ? payload.issueKey : undefined,
      }),
    approve: async ({ payload, context }) => svc(actorOf(context)).decide(actorOf(context), str(payload?.proposalId), "approve", str(payload?.reason)),
    reject: async ({ payload, context }) => svc(actorOf(context)).decide(actorOf(context), str(payload?.proposalId), "reject", str(payload?.reason)),
    setKillSwitch: async ({ payload, context }) => svc(actorOf(context)).setKillSwitch(actorOf(context), payload?.on === true),
    savePolicy: async ({ payload, context }) => svc(actorOf(context)).savePolicy(actorOf(context), (payload?.changes ?? {}) as never),
    verifyLedger: async ({ context }) => svc(actorOf(context)).verifyLedger(),
    policyView: async ({ context }) => svc(actorOf(context)).policyView(actorOf(context)),
    exportLedger: async ({ context }) => svc(actorOf(context)).exportLedger(actorOf(context)),
  };

  const consumer = async (event: { body?: { proposalId?: unknown } }) => {
    const id = typeof event?.body?.proposalId === "string" ? event.body.proposalId : "";
    return id ? svc("").execute(id) : { outcome: "skipped", detail: "no proposal id" };
  };

  const housekeeping = async () => svc("").housekeeping();

  return { actions, resolvers, consumer, housekeeping };
}
