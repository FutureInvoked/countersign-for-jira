/**
 * Fixes for the adversarial review of 2026-11-10: F-06 (rate cap), F-10 (column lengths), F-16 (policy
 * validation), F-18 (duplicate intent), F-19 (transition target bound in the hash).
 */
import { describe, expect, it } from "vitest";
import { FakeJira } from "../../src/adapters/fake-jira";
import { ForgeSqlRepo, MIGRATIONS, type SqlLike } from "../../src/adapters/forge-sql-repo";
import { InMemoryRepo } from "../../src/adapters/in-memory-repo";
import type { Repo } from "../../src/adapters/ports";
import { makeHandlers } from "../../src/app/handlers";
import { Countersign } from "../../src/app/service";
import { buildPlan, executePlan, type ExecuteDeps } from "../../src/core/executor-plan";
import { payloadHash } from "../../src/core/hash";
import { DEFAULT_POLICY, evaluateStatic, mergePolicy, normalisePolicy, PolicyConfigError, type PolicyConfig, type PolicyDraft } from "../../src/core/policy";
import { checkHistory, intentKey, nextPolicyVersion, type HistoryEntry } from "../../src/core/policy-history";
import { createProposal, type Proposal } from "../../src/core/proposal";
import { parsePolicyForm } from "../../src/frontend/view-model";
import { SHIP_TRANSITIONS, SHIP_USERS } from "../../src/fixtures/ship";
import { makeKvs, makeSqlJs, migrate } from "../support/sqljs-forge";

const { mira, alex, sam } = SHIP_USERS;
const as = (u: { accountId: string }) => ({ principal: { accountId: u.accountId } });
const ui = (u: { accountId: string }) => ({ accountId: u.accountId });
const NOW = new Date("2026-12-01T12:00:00Z");
const HOUR = 3_600_000;

function setup(repo: Repo = new InMemoryRepo(), jira = new FakeJira()) {
  const clock = { t: NOW.getTime() };
  const svc = new Countersign({ jira, repo, now: () => new Date((clock.t += 1000)), enqueue: async () => {} });
  return { jira, repo, svc, clock, h: makeHandlers(() => svc) };
}

describe("F-06 rate cap: keyed on requester + channel, re-checked before a run", () => {
  it("F-06 cap 2: five proposals made first and approved later; two run, the rest wait in the queue and run after the hour", async () => {
    const { h, svc, repo, clock } = setup();
    expect(((await h.resolvers.savePolicy!({ payload: { changes: { maxExecutedPerAgentPerHour: 2 } }, context: ui(alex) })) as { ok: boolean }).ok).toBe(true);
    const ids: string[] = [];
    for (const k of ["SHIP-21", "SHIP-22", "SHIP-23", "SHIP-24", "SHIP-25"]) {
      const r = await h.actions.proposeTransition({ issueKeys: k, toStatus: "In Progress", context: { agentId: "agent-1" } }, as(mira));
      expect(r.proposal!.status).toBe("pending");
      ids.push(r.proposal!.id);
    }
    const outcomes: string[] = [];
    for (const id of ids) {
      await h.resolvers.approve!({ payload: { proposalId: id }, context: ui(alex) });
      const run = await svc.execute(id);
      outcomes.push(run.outcome);
    }
    expect(outcomes).toEqual(["executed", "executed", "aborted", "aborted", "aborted"]);
    const statuses = async () => Promise.all(ids.map(async (id) => (await repo.getProposal(id))!.status));
    // Review R2: over the cap is a wait, not a refusal. Nothing about it is final and no approval is lost.
    expect(await statuses()).toEqual(["executed", "executed", "queued", "queued", "queued"]);
    const entries = await repo.ledger.all();
    expect(entries.filter((e) => e.proposalId === ids[2] && ["policy_blocked", "policy_changed", "blocked"].includes(e.event))).toHaveLength(0);
    // An hour later the budget is free again: two more run, the fifth waits once more.
    clock.t += HOUR;
    for (const id of ids.slice(2)) await svc.execute(id);
    expect(await statuses()).toEqual(["executed", "executed", "executed", "executed", "queued"]);
  });

  it("F-06 a new agent id is not a new budget: the cap follows the requester", async () => {
    const { h } = setup();
    await h.resolvers.savePolicy!({ payload: { changes: { maxExecutedPerAgentPerHour: 1 } }, context: ui(alex) });
    const a = await h.actions.proposeComment({ issueKey: "SHIP-1", body: "one", context: { agentId: "x1" } }, as(mira));
    const b = await h.actions.proposeComment({ issueKey: "SHIP-2", body: "two", context: { agentId: "x2" } }, as(mira));
    expect([a.proposal!.status, b.proposal!.status]).toEqual(["queued", "blocked"]);
    expect(b.violations!.map((v) => v.code)).toContain("rate_cap");
    // another person (same agent id) has their own budget
    const c = await h.actions.proposeComment({ issueKey: "SHIP-2", body: "two", context: { agentId: "x1" } }, as(sam));
    expect(c.proposal!.status).toBe("queued");
  });

  it("F-06 MCP callers no longer share one key: each requester has a budget per channel", async () => {
    const { h } = setup();
    await h.resolvers.savePolicy!({ payload: { changes: { maxExecutedPerAgentPerHour: 1 } }, context: ui(alex) });
    const a = await h.actions.proposeComment({ issueKey: "SHIP-1", body: "one" }, as(mira));
    const b = await h.actions.proposeComment({ issueKey: "SHIP-2", body: "two" }, as(sam));
    const c = await h.actions.proposeComment({ issueKey: "SHIP-3", body: "three", context: { agentId: "rovo-1" } }, as(mira)); // other channel
    const d = await h.actions.proposeComment({ issueKey: "SHIP-4", body: "four" }, as(mira));
    expect([a, b, c, d].map((r) => r.proposal!.status)).toEqual(["queued", "queued", "queued", "blocked"]);
  });

  it("F-06 checkHistory counts the requester's proposals on this channel whatever the agent key", () => {
    const p = mergePolicy({ maxExecutedPerAgentPerHour: 2 });
    const draft: PolicyDraft = { opType: "comment", projectKey: "SHIP", issueKeys: ["SHIP-1"], commentBody: "x" };
    const e = (over: Partial<HistoryEntry>): HistoryEntry => ({
      proposalId: "CS-1", intentKey: "other", status: "executed", agentKey: "a", requesterAccountId: "acc-mira", channel: "rovo", at: new Date(NOW.getTime() - 60_000), ...over,
    });
    const ctx = { proposalId: "CS-99", agentKey: "brand-new", requesterAccountId: "acc-mira", channel: "rovo" as const };
    const h = [e({ proposalId: "CS-1", agentKey: "a" }), e({ proposalId: "CS-2", agentKey: "b" })];
    expect(checkHistory(draft, ctx, h, p, NOW).map((v) => v.code)).toContain("rate_cap");
    expect(checkHistory(draft, { ...ctx, channel: "mcp" }, h, p, NOW)).toEqual([]);
    expect(checkHistory(draft, { ...ctx, requesterAccountId: "acc-sam" }, h, p, NOW)).toEqual([]);
  });

  it("F-06 both repos report requester and channel in history", async () => {
    const sql = await makeSqlJs();
    await migrate(sql);
    for (const repo of [new InMemoryRepo(), new ForgeSqlRepo(sql, makeKvs())]) {
      const { h } = setup(repo);
      await h.actions.proposeComment({ issueKey: "SHIP-1", body: "one" }, as(mira));
      const [entry] = await repo.history(new Date(NOW.getTime() - HOUR));
      expect(entry).toMatchObject({ requesterAccountId: "acc-mira", channel: "mcp", agentKey: "mcp" });
    }
  });
});

/** Column sizes from the DDL, e.g. proposal.agent_key → 64. */
function columnLimits(): Map<string, number> {
  const out = new Map<string, number>();
  for (const [, ddl] of MIGRATIONS) {
    const table = /CREATE TABLE IF NOT EXISTS (\w+)/.exec(ddl)?.[1];
    if (!table) continue;
    for (const m of ddl.matchAll(/(\w+) (?:VAR)?CHAR\((\d+)\)/g)) out.set(`${table}.${m[1]}`, Number(m[2]));
  }
  return out;
}

/** A SqlLike that records every string written into a length-limited column that doesn't fit. */
function guarded(inner: SqlLike, limits: Map<string, number>, overflows: string[]): SqlLike {
  return {
    prepare<T>(query: string) {
      const stmt = inner.prepare<T>(query);
      return {
        bindParams(...args: unknown[]) {
          let cols: string[] = [];
          let table = "";
          const ins = /^\s*INSERT INTO (\w+) \(([^)]+)\)/i.exec(query);
          const upd = /^\s*UPDATE (\w+) SET (.+?) WHERE/i.exec(query);
          if (ins) [table, cols] = [ins[1]!, ins[2]!.split(",").map((c) => c.trim())];
          else if (upd) [table, cols] = [upd[1]!, upd[2]!.split(",").map((c) => c.trim().split(/\s*=/)[0]!)];
          cols.forEach((c, i) => {
            const max = limits.get(`${table}.${c}`);
            const v = args[i];
            if (max !== undefined && typeof v === "string" && v.length > max) overflows.push(`${table}.${c} (${v.length} > ${max})`);
          });
          return stmt.bindParams(...args);
        },
      };
    },
  };
}

describe("F-10 every string written into a length-limited column fits", () => {
  it("F-10 the DDL limits the app relies on are what this guard reads", () => {
    const l = columnLimits();
    expect([l.get("proposal.agent_key"), l.get("proposal.project_key"), l.get("proposal.id"), l.get("approval.approver"), l.get("op_done.idempotency_key")]).toEqual([64, 16, 16, 128, 40]);
  });

  it("F-10 a long Rovo agent id is cut to 64 characters", async () => {
    const { h, repo } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done", context: { agentId: "ari:cloud:rovo::agent/" + "x".repeat(500) } }, as(mira));
    expect((await repo.getProposal(r.proposal!.id))!.agentKey).toHaveLength(64);
  });

  it("F-10 a full run on the SQL repo (long agent id, junk project key, approve, execute, policy, kill switch) never overflows a column", async () => {
    const sql = await makeSqlJs();
    await migrate(sql);
    const overflows: string[] = [];
    const repo = new ForgeSqlRepo(guarded(sql, columnLimits(), overflows), makeKvs());
    const { h, svc } = setup(repo);
    const long = { agentId: "ari:cloud:rovo::agent/" + "y".repeat(300) };
    const t = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done", context: long }, as(mira));
    await h.resolvers.approve!({ payload: { proposalId: t.proposal!.id }, context: ui(alex) });
    expect((await svc.execute(t.proposal!.id)).outcome).toBe("executed");
    const c = await h.actions.proposeComment({ issueKey: "SHIP-1", body: "hello", context: long }, as(mira));
    await svc.execute(c.proposal!.id);
    // a blocked proposal is stored too: its project key is whatever the caller sent
    const junk = await h.actions.proposeTransition({ issueKeys: "SHIP-9", toStatus: "Done", project: "NOT_A_PROJECT_KEY_AT_ALL_" + "Z".repeat(40) }, as(mira));
    expect(junk.proposal!.status).toBe("blocked");
    await h.resolvers.savePolicy!({ payload: { changes: { maxCommentLength: 4000 } }, context: ui(alex) });
    await h.resolvers.setKillSwitch!({ payload: { on: true }, context: ui(alex) });
    expect(overflows).toEqual([]);
  });
});

describe("F-16 policy validation", () => {
  it("F-16 savePolicy refuses a malformed list; later transition proposals still work", async () => {
    const { h } = setup();
    const saved = (await h.resolvers.savePolicy!({ payload: { changes: { doneStatuses: null } }, context: ui(alex) })) as { ok: boolean };
    expect(saved.ok).toBe(false);
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    expect(r.proposal!.status).toBe("pending");
  });

  it.each([
    ["editableFields", "labels"],
    ["editableFields", [""]],
    ["editableFields", [42]],
    ["allowedTargetStatuses", null],
    ["allowedTargetStatuses", ["Done", "   "]],
    ["doneStatuses", null],
    ["doneStatuses", ["x".repeat(256)]],
    ["doneStatuses", Array.from({ length: 101 }, (_, i) => `S${i}`)],
    ["freezeWindows", {}],
    ["freezeWindows", null],
  ])("F-16 mergePolicy rejects a malformed %s (case %#)", (key, value) => {
    expect(() => mergePolicy({ [key]: value } as never)).toThrow(PolicyConfigError);
  });

  it("F-16 unknown top-level keys are refused and not persisted", async () => {
    expect(() => nextPolicyVersion(DEFAULT_POLICY, { bogus: 1 } as never, "acc-alex", NOW)).toThrow(PolicyConfigError);
    const { h, repo } = setup();
    expect(((await h.resolvers.savePolicy!({ payload: { changes: { maxCommentLength: 4000, shadowMode: true } }, context: ui(alex) })) as { ok: boolean }).ok).toBe(false);
    expect((await repo.getPolicy()).version).toBe(1);
  });

  it("F-16 issues per proposal is capped at 100, in the policy and in the admin form", () => {
    expect(mergePolicy({ maxIssuesPerProposal: 100 }).maxIssuesPerProposal).toBe(100);
    expect(() => mergePolicy({ maxIssuesPerProposal: 101 })).toThrow(PolicyConfigError);
    expect(parsePolicyForm({ maxIssuesPerProposal: "101" }).errors).toHaveLength(1);
    expect(parsePolicyForm({ maxIssuesPerProposal: "100" })).toEqual({ changes: { maxIssuesPerProposal: 100 }, errors: [] });
    expect(parsePolicyForm({ ttlHours: "721" }).errors).toHaveLength(1);
    expect(parsePolicyForm({ maxExecutedPerAgentPerHour: "1001" }).errors).toHaveLength(1);
  });

  it("F-16 a stored policy that is already malformed doesn't crash proposing; bad allow-lists fail closed", async () => {
    const repo = new InMemoryRepo();
    const bad = { ...DEFAULT_POLICY, version: 2, doneStatuses: null, editableFields: "labels", ttlHours: "soon", maxIssuesPerProposal: null, freezeWindows: "none", stray: 1 } as unknown as PolicyConfig;
    await repo.savePolicyVersion({ policy: bad, hash: "h", editorAccountId: "acc-alex", at: NOW.toISOString() });
    const { h } = setup(repo);
    const t = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    expect(t.proposal!.status).toBe("pending");
    const e = await h.actions.proposeEditFields({ issueKeys: "SHIP-3", field: "labels", value: "a" }, as(mira));
    expect(e.violations!.map((v) => v.code)).toContain("field_not_allowed");
    // and an admin can still save a fix (the stray key from the stored version is dropped)
    expect(((await h.resolvers.savePolicy!({ payload: { changes: { maxCommentLength: 4000 } }, context: ui(alex) })) as { ok: boolean }).ok).toBe(true);
    const fixed = await repo.getPolicy();
    expect(fixed).not.toHaveProperty("stray");
    expect(fixed.doneStatuses).toEqual(DEFAULT_POLICY.doneStatuses);
  });

  it("F-16 normalisePolicy keeps a valid policy as it is", () => {
    const p = mergePolicy({ maxIssuesPerProposal: 50, doneStatuses: ["Shipped"], projectsInScope: ["SHIP"] });
    expect(normalisePolicy(p)).toEqual(p);
    expect(evaluateStatic({ opType: "transition", projectKey: "SHIP", issueKeys: ["SHIP-1"], targetStatus: "Done" }, normalisePolicy({ ...p, tiers: { ...p.tiers, transition: "never" } } as never), NOW).codes).toContain("tier_blocked");
  });
});

describe("F-18 duplicate intent survives formatting and covers the TTL", () => {
  it("F-18 labels 'a,b', 'b,a' and ' b , a , a' are one intent", async () => {
    const { h } = setup();
    const a = await h.actions.proposeEditFields({ issueKeys: "SHIP-3", field: "labels", value: "a,b" }, as(mira));
    const b = await h.actions.proposeEditFields({ issueKeys: "SHIP-3", field: "labels", value: "b,a" }, as(mira));
    expect([a.proposal!.status, b.proposal!.status]).toEqual(["pending", "blocked"]);
    expect(b.violations!.map((v) => v.code)).toContain("duplicate_intent");
    const base: PolicyDraft = { opType: "edit_field", projectKey: "SHIP", issueKeys: ["SHIP-3"], field: "labels", value: "a,b" };
    expect(intentKey({ ...base, value: " b , a , a" })).toBe(intentKey(base));
    expect(intentKey({ ...base, value: ["b", "a"] })).toBe(intentKey(base));
    expect(intentKey({ ...base, field: "fixVersions", value: "2.5, 2.4" })).toBe(intentKey({ ...base, field: "fixVersions", value: ["2.4", "2.5"] }));
    expect(intentKey({ ...base, field: "priority", value: " High " })).toBe(intentKey({ ...base, field: "priority", value: "High" }));
    expect(intentKey({ ...base, value: "a,c" })).not.toBe(intentKey(base));
  });

  it("F-18 with a 72 h TTL, the same change proposed 48 h later is still a duplicate", async () => {
    const { h, clock } = setup();
    await h.resolvers.savePolicy!({ payload: { changes: { ttlHours: 72 } }, context: ui(alex) });
    const a = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    clock.t += 48 * HOUR;
    const b = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(mira));
    expect([a.proposal!.status, b.proposal!.status]).toEqual(["pending", "blocked"]);
    expect(b.violations!.map((v) => v.code)).toContain("duplicate_intent");
  });
});

describe("F-19 the transition's target status is part of the hashed payload", () => {
  const tr: PolicyDraft = { opType: "transition", projectKey: "SHIP", issueKeys: ["SHIP-3"], targetStatus: "Done" };
  const deps = (j: FakeJira, repo: InMemoryRepo): ExecuteDeps => ({
    jira: j, repo, now: () => NOW, killSwitch: async () => ({ on: false }),
    attribution: { requesterAccountId: "acc-mira", agentKey: "a", approvers: ["acc-alex"] },
  });
  async function queued(j: FakeJira): Promise<Proposal> {
    const { plan } = await buildPlan(tr, j, NOW);
    const { proposal } = createProposal({
      id: "CS-7", now: NOW, channel: "rovo", agentKey: "a", requesterAccountId: "acc-mira", draft: tr,
      ops: plan!.ops, preconditions: plan!.preconditions, diff: plan!.diff, evidenceIds: [], knownEvidenceIds: new Set(), reason: "r",
    }, DEFAULT_POLICY, [], { on: false });
    return { ...proposal!, status: "queued" };
  }

  it("F-19 buildPlan records the target status in the transition precondition", async () => {
    const { plan } = await buildPlan(tr, new FakeJira(), NOW);
    expect(plan!.preconditions[0]).toMatchObject({ issueKey: "SHIP-3", check: "status", toStatus: "Done" });
  });

  it("F-19 if the hashed transition id now leads somewhere else, the op is stale and nothing is written", async () => {
    const j = new FakeJira();
    const p = await queued(j);
    j.getTransitions = async () => SHIP_TRANSITIONS.map((t) => (t.id === "31" ? { ...t, toStatus: "Closed" } : t)); // workflow edited after approval
    const r = await executePlan(p, deps(j, new InMemoryRepo()));
    expect(r.ops.map((o) => o.result)).toEqual(["stale"]);
    expect(r.ops[0]!.detail).toMatch(/no longer leads to Done/);
    expect(j.writes).toEqual([]);
  });

  it("F-19 a stored proposal from before the field existed still executes", async () => {
    const j = new FakeJira();
    const p = await queued(j);
    const preconditions = p.preconditions.map(({ toStatus: _t, ...rest }) => rest);
    const old = { ...p, preconditions, payloadHash: payloadHash({ opType: p.opType, ops: p.ops, preconditions }) };
    const r = await executePlan(old, deps(j, new InMemoryRepo()));
    expect(r.outcome).toBe("executed");
  });
});
