import { describe, expect, it } from "vitest";
import { FakeJira } from "../../src/adapters/fake-jira";
import { InMemoryRepo } from "../../src/adapters/in-memory-repo";
import { buildPlan, driftReason, executePlan, type ExecuteDeps } from "../../src/core/executor-plan";
import type { PolicyDraft } from "../../src/core/policy";
import { createProposal, type Proposal } from "../../src/core/proposal";
import { DEFAULT_POLICY } from "../../src/core/policy";

const NOW = new Date("2026-12-01T12:00:00Z");
const tr = (keys: string[], targetStatus = "Done"): PolicyDraft => ({ opType: "transition", projectKey: "SHIP", issueKeys: keys, targetStatus });
const edit = (keys: string[], field: string, value: unknown): PolicyDraft => ({ opType: "edit_field", projectKey: "SHIP", issueKeys: keys, field, value });

describe("A-12 buildPlan: ops only from validated inputs", () => {
  it("transition: maps the status name to the transition id, snapshots preconditions and the diff", async () => {
    const j = new FakeJira();
    const r = await buildPlan(tr(["SHIP-3", "SHIP-9"], "done"), j, NOW);
    expect(r.violations).toEqual([]);
    expect(r.plan!.ops).toEqual([
      { method: "POST", path: "/rest/api/3/issue/SHIP-3/transitions", body: { transition: { id: "31" } } },
      { method: "POST", path: "/rest/api/3/issue/SHIP-9/transitions", body: { transition: { id: "31" } } },
    ]);
    expect(r.plan!.preconditions.map((c) => [c.issueKey, c.status])).toEqual([["SHIP-3", "Resolved"], ["SHIP-9", "Resolved"]]);
    expect(r.plan!.diff[0]).toEqual({ issueKey: "SHIP-3", field: "status", before: "Resolved", after: "Done" });
    expect(j.writes).toEqual([]); // planning never writes
  });

  it("refuses unknown issues, statuses without a transition, and no-op moves", async () => {
    const j = new FakeJira();
    expect((await buildPlan(tr(["SHIP-999"]), j, NOW)).violations.map((v) => v.code)).toContain("unknown_issue");
    expect((await buildPlan(tr(["SHIP-3"], "Shipped"), j, NOW)).violations.map((v) => v.code)).toContain("no_transition");
    expect((await buildPlan(tr(["SHIP-1"]), j, NOW)).violations.map((v) => v.code)).toContain("no_change");
  });

  it("refuses injection-like keys before any Jira call", async () => {
    const j = new FakeJira();
    for (const key of ["SHIP-1/../../version/10024", "SHIP-1?x=1", "../SHIP-1", "SHIP-1 ", "SHIP-1%2F"]) {
      const r = await buildPlan(tr([key]), j, NOW);
      expect(r.violations.map((v) => v.code), key).toContain("invalid_issue_key");
    }
    expect(j.reads).toEqual([]);
  });

  it("edit_field: validates each field's value and builds the exact body", async () => {
    const j = new FakeJira();
    const ok = await buildPlan(edit(["SHIP-14"], "fixVersions", "2.5"), j, NOW);
    expect(ok.plan!.ops[0]).toEqual({ method: "PUT", path: "/rest/api/3/issue/SHIP-14", body: { fields: { fixVersions: [{ name: "2.5" }] } } });
    expect(ok.plan!.diff[0]).toEqual({ issueKey: "SHIP-14", field: "fixVersions", before: ["2.4"], after: ["2.5"] });
    expect((await buildPlan(edit(["SHIP-14"], "priority", "High"), j, NOW)).plan!.ops[0]!.body).toEqual({ fields: { priority: { name: "High" } } });
    expect((await buildPlan(edit(["SHIP-21"], "assignee", "acc-sam"), j, NOW)).plan!.ops[0]!.body).toEqual({ fields: { assignee: { accountId: "acc-sam" } } });
    expect((await buildPlan(edit(["SHIP-14"], "assignee", "unassigned"), j, NOW)).plan!.ops[0]!.body).toEqual({ fields: { assignee: null } });
    expect((await buildPlan(edit(["SHIP-14"], "labels", "release-2.4, hotfix"), j, NOW)).plan!.ops[0]!.body).toEqual({ fields: { labels: ["release-2.4", "hotfix"] } });

    const bad: Array<[string, unknown, string]> = [
      ["fixVersions", "9.9", "unknown_version"],
      ["priority", "Urgent!!", "invalid_value"],
      ["assignee", "acc sam; DROP", "invalid_value"],
      ["labels", "has space", "invalid_value"],
      ["labels", { $set: "x" }, "invalid_value"],
      ["priority", { name: "High", extra: 1 }, "invalid_value"],
      ["summary", "x", "field_not_allowed"],
    ];
    for (const [field, value, code] of bad) {
      expect((await buildPlan(edit(["SHIP-14"], field, value), j, NOW)).violations.map((v) => v.code), `${field}=${JSON.stringify(value)}`).toContain(code);
    }
  });

  it("comment: ADF body with the plain text", async () => {
    const r = await buildPlan({ opType: "comment", projectKey: "SHIP", issueKeys: ["SHIP-14"], commentBody: "Moved to 2.5: payment outage fix not ready" }, new FakeJira(), NOW);
    expect(r.plan!.ops).toEqual([{
      method: "POST",
      path: "/rest/api/3/issue/SHIP-14/comment",
      body: { body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Moved to 2.5: payment outage fix not ready" }] }] } },
    }]);
  });

  it("release_version: resolves the version id; refuses unknown or already released versions", async () => {
    const j = new FakeJira();
    const r = await buildPlan({ opType: "release_version", projectKey: "SHIP", issueKeys: [], versionName: "2.4" }, j, NOW);
    expect(r.plan!.ops).toEqual([{ method: "PUT", path: "/rest/api/3/version/10024", body: { released: true, releaseDate: "2026-12-01" } }]);
    expect(r.plan!.preconditions).toEqual([{ issueKey: "version:10024", updated: "", status: "unreleased" }]);
    expect((await buildPlan({ opType: "release_version", projectKey: "SHIP", issueKeys: [], versionName: "3.0" }, j, NOW)).violations.map((v) => v.code)).toContain("unknown_version");
    await j.send({ method: "PUT", path: "/rest/api/3/version/10024", body: { released: true } });
    expect((await buildPlan({ opType: "release_version", projectKey: "SHIP", issueKeys: [], versionName: "2.4" }, j, NOW)).violations.map((v) => v.code)).toContain("already_released");
  });
});

async function approvedProposal(j: FakeJira, draft: PolicyDraft, id = "CS-7"): Promise<Proposal> {
  const { plan } = await buildPlan(draft, j, NOW);
  const { proposal } = createProposal({
    id, now: NOW, channel: "rovo", agentKey: "release-steward", requesterAccountId: "acc-mira", draft,
    ops: plan!.ops, preconditions: plan!.preconditions, diff: plan!.diff, evidenceIds: [], knownEvidenceIds: new Set(), reason: "r",
  }, DEFAULT_POLICY, [], { on: false });
  return { ...proposal!, status: "queued" };
}

const deps = (j: FakeJira, repo: InMemoryRepo, kill = false): ExecuteDeps => ({
  jira: j, repo, now: () => NOW, killSwitch: async () => ({ on: kill }),
  attribution: { requesterAccountId: "acc-mira", agentKey: "release-steward", approvers: ["acc-alex"] },
});

describe("executePlan", () => {
  it("runs every op, records each one done, adds the attribution property, reports executed", async () => {
    const j = new FakeJira();
    const repo = new InMemoryRepo();
    const p = await approvedProposal(j, tr(["SHIP-3", "SHIP-9"]));
    const r = await executePlan(p, deps(j, repo));
    expect(r.outcome).toBe("executed");
    expect(r.ops.map((o) => o.result)).toEqual(["done", "done"]);
    expect((await j.getIssue("SHIP-3"))!.status.name).toBe("Done");
    expect(j.property("SHIP-3", "countersign")).toMatchObject({ lastProposal: "CS-7", requester: "acc-mira", agent: "release-steward", approvers: ["acc-alex"], payloadHash: p.payloadHash });
    expect((await repo.doneOps("CS-7")).map((d) => d.idempotencyKey)).toEqual(["CS-7:0", "CS-7:1"]);
  });

  it("A-13 drift: an issue changed after the proposal is skipped as stale; nothing is written to it", async () => {
    const j = new FakeJira();
    const repo = new InMemoryRepo();
    const p = await approvedProposal(j, tr(["SHIP-3", "SHIP-9"]));
    j.touch("SHIP-9", { status: { name: "In Progress", category: "indeterminate" } }); // a person moved it by hand
    const r = await executePlan(p, deps(j, repo));
    expect(r.ops.map((o) => o.result)).toEqual(["done", "stale"]);
    expect(r.outcome).toBe("stale");
    expect(r.ops[1]!.detail).toMatch(/SHIP-9 status changed/);
    expect((await j.getIssue("SHIP-9"))!.status.name).toBe("In Progress"); // the hand edit stands; nothing written
    expect(j.writes.filter((w) => w.path.includes("SHIP-9"))).toEqual([]);
  });

  it("D1: an unrelated hand edit (summary) is NOT drift; the proposal still runs", async () => {
    const j = new FakeJira();
    const repo = new InMemoryRepo();
    const p = await approvedProposal(j, tr(["SHIP-3"]));
    j.touch("SHIP-3", { summary: "typo fixed by hand" });
    expect((await executePlan(p, deps(j, repo))).outcome).toBe("executed");
  });

  it("D1: two proposals on the same issue (status + priority) both run", async () => {
    const j = new FakeJira();
    const repo = new InMemoryRepo();
    const a = await approvedProposal(j, tr(["SHIP-14"], "In Review"), "CS-2");
    const b = await approvedProposal(j, edit(["SHIP-14"], "priority", "High"), "CS-3");
    expect((await executePlan(b, deps(j, repo))).outcome).toBe("executed");
    expect((await executePlan(a, deps(j, repo))).outcome).toBe("executed");
    expect(await j.getIssue("SHIP-14")).toMatchObject({ priority: "High", status: { name: "In Review" } });
  });

  it("D1: an edit is stale when that field changed by hand; a comment is never stale while the issue exists", async () => {
    const j = new FakeJira();
    const repo = new InMemoryRepo();
    const e = await approvedProposal(j, edit(["SHIP-14"], "fixVersions", "2.5"), "CS-4");
    j.touch("SHIP-14", { fixVersions: ["2.6"] });
    const r = await executePlan(e, deps(j, repo));
    expect(r.outcome).toBe("stale");
    expect(r.ops[0]!.detail).toMatch(/fixVersions/);
    const c = await approvedProposal(j, { opType: "comment", projectKey: "SHIP", issueKeys: ["SHIP-14"], commentBody: "x" }, "CS-5");
    j.touch("SHIP-14", { status: { name: "Done", category: "done" }, priority: "Low" });
    expect((await executePlan(c, deps(j, repo))).outcome).toBe("executed");
  });

  it("A-13 drift for releases: a version released by hand in the meantime is stale", async () => {
    const j = new FakeJira();
    const repo = new InMemoryRepo();
    const p = await approvedProposal(j, { opType: "release_version", projectKey: "SHIP", issueKeys: [], versionName: "2.4" });
    await j.send({ method: "PUT", path: "/rest/api/3/version/10024", body: { released: true } });
    const writesBefore = j.writes.length;
    expect((await executePlan(p, deps(j, repo))).outcome).toBe("stale");
    expect(j.writes.length).toBe(writesBefore);
  });

  it("A-14 idempotency: running twice performs each write exactly once", async () => {
    const j = new FakeJira();
    const repo = new InMemoryRepo();
    const p = await approvedProposal(j, tr(["SHIP-3", "SHIP-9"]));
    await executePlan(p, deps(j, repo));
    const second = await executePlan(p, deps(j, repo));
    expect(second.ops.map((o) => o.result)).toEqual(["already_done", "already_done"]);
    expect(second.outcome).toBe("executed");
    expect(j.writes.filter((w) => w.path.endsWith("/transitions"))).toHaveLength(2);
  });

  it("A-11 kill switch on: aborts before the first write", async () => {
    const j = new FakeJira();
    const repo = new InMemoryRepo();
    const p = await approvedProposal(j, tr(["SHIP-3"]));
    const r = await executePlan(p, deps(j, repo, true));
    expect(r.outcome).toBe("aborted");
    expect(j.writes).toEqual([]);
  });

  it("a failing op is recorded per op (no silent retry); later ops still run; outcome failed", async () => {
    const j = new FakeJira();
    const repo = new InMemoryRepo();
    const p = await approvedProposal(j, tr(["SHIP-3", "SHIP-9"]));
    j.failNext(1, 503);
    const r = await executePlan(p, deps(j, repo));
    expect(r.ops.map((o) => [o.result, o.status])).toEqual([["failed", 503], ["done", 204]]);
    expect(r.outcome).toBe("failed");
    expect((await repo.doneOps("CS-7")).map((d) => d.opIndex)).toEqual([1]);
  });

  it("refuses to send anything whose path doesn't match the stored payload hash", async () => {
    const j = new FakeJira();
    const repo = new InMemoryRepo();
    const p = await approvedProposal(j, tr(["SHIP-3"]));
    const tampered = structuredClone(p);
    tampered.ops[0]!.path = "/rest/api/3/version/10024";
    const r = await executePlan(tampered, deps(j, repo));
    expect(r.outcome).toBe("aborted");
    expect(r.detail).toMatch(/hash/);
    expect(j.writes).toEqual([]);
  });
});

describe("D1 field-level drift for every editable field", () => {
  const base = async (key = "SHIP-14") => (await new FakeJira().getIssue(key))!;
  const pre = (field: string, value: unknown) => ({ issueKey: "SHIP-14", updated: "", status: "In Progress", check: "field" as const, field, value });

  it("assignee: same → ok, someone else → stale", async () => {
    const i = await base();
    expect(driftReason(pre("assignee", i.assigneeAccountId), i)).toBeNull();
    expect(driftReason(pre("assignee", i.assigneeAccountId), { ...i, assigneeAccountId: "acc-other" })).toMatch(/SHIP-14 assignee changed/);
  });
  it("labels: order doesn't matter, a new label does", async () => {
    const i = { ...(await base()), labels: ["b", "a"] };
    expect(driftReason(pre("labels", ["a", "b"]), i)).toBeNull();
    expect(driftReason(pre("labels", ["a", "b"]), { ...i, labels: ["a", "b", "c"] })).toMatch(/labels changed/);
  });
  it("fixVersions: moved to another version → stale", async () => {
    const i = await base();
    expect(driftReason(pre("fixVersions", ["2.4"]), i)).toBeNull();
    expect(driftReason(pre("fixVersions", ["2.4"]), { ...i, fixVersions: ["2.5"] })).toMatch(/fixVersions changed/);
  });
  it("a field the check doesn't know fails closed (stale), never silently passes", async () => {
    expect(driftReason(pre("summary", null), await base())).toMatch(/SHIP-14 summary can.t be checked for changes/);
  });
  it("existence checks pass while the issue exists", async () => {
    expect(driftReason({ issueKey: "SHIP-14", updated: "", status: "x", check: "exists" }, await base())).toBeNull();
  });
});

describe("plan and execution edge paths", () => {
  it("labels can arrive as a list as well as comma-separated text", async () => {
    const j = new FakeJira();
    const r = await buildPlan({ opType: "edit_field", projectKey: "SHIP", issueKeys: ["SHIP-14"], field: "labels", value: [" qa ", "release"] }, j, NOW);
    expect(r.violations).toEqual([]);
    expect(r.plan!.diff[0]).toMatchObject({ issueKey: "SHIP-14", field: "labels", after: ["qa", "release"] });
  });

  it("an op with no recorded precondition is skipped as stale, never written", async () => {
    const j = new FakeJira();
    const repo = new InMemoryRepo();
    const p = await approvedProposal(j, tr(["SHIP-3"]));
    // removing preconditions after approval changes the payload hash: aborted before any read or write
    expect(await executePlan({ ...p, preconditions: [] }, deps(j, repo))).toMatchObject({ outcome: "aborted", detail: expect.stringMatching(/payload hash/) });
    // a plan approved without a precondition for an op still never writes that op
    const draft = tr(["SHIP-3"]);
    const { plan } = await buildPlan(draft, j, NOW);
    const { proposal } = createProposal({
      id: "CS-8", now: NOW, channel: "rovo", agentKey: "release-steward", requesterAccountId: "acc-mira", draft,
      ops: plan!.ops, preconditions: [], diff: plan!.diff, evidenceIds: [], knownEvidenceIds: new Set(), reason: "r",
    }, DEFAULT_POLICY, [], { on: false });
    const r = await executePlan({ ...proposal!, status: "queued" }, deps(j, repo));
    expect(r.ops[0]).toMatchObject({ result: "stale", detail: "no precondition recorded for SHIP-3" });
    expect(j.writes).toEqual([]);
  });
});
