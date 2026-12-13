/**
 * A-49 read-back receipts: a 2xx from Jira is not proof the approved change is in Jira.
 * After each write the executor reads the target back and records verified / false_success /
 * unverifiable. A-50: the attribution property write is checked too.
 */
import { describe, expect, it } from "vitest";
import { FakeJira } from "../../src/adapters/fake-jira";
import { InMemoryRepo } from "../../src/adapters/in-memory-repo";
import { Countersign } from "../../src/app/service";
import { makeHandlers } from "../../src/app/handlers";
import { buildPlan, executePlan, type ExecuteDeps } from "../../src/core/executor-plan";
import { verifyChain } from "../../src/core/ledger";
import { DEFAULT_POLICY, type PolicyDraft } from "../../src/core/policy";
import { createProposal, type Proposal } from "../../src/core/proposal";
import { ledgerReceipts, summarize, type Receipt } from "../../src/core/receipt";
import { readiness } from "../../src/core/evidence";
import { SHIP_USERS, shipIssues } from "../../src/fixtures/ship";

const NOW = new Date("2026-12-01T12:00:00Z");
const tr = (keys: string[], targetStatus = "Done"): PolicyDraft => ({ opType: "transition", projectKey: "SHIP", issueKeys: keys, targetStatus });
const edit = (keys: string[], field: string, value: unknown): PolicyDraft => ({ opType: "edit_field", projectKey: "SHIP", issueKeys: keys, field, value });
const comment = (keys: string[], text = "Released in 2.4"): PolicyDraft => ({ opType: "comment", projectKey: "SHIP", issueKeys: keys, commentBody: text });
const release = (versionName = "2.4"): PolicyDraft => ({ opType: "release_version", projectKey: "SHIP", issueKeys: [], versionName });

async function approved(j: FakeJira, draft: PolicyDraft, id = "CS-7"): Promise<Proposal> {
  const { plan, violations } = await buildPlan(draft, j, NOW);
  if (!plan) throw new Error(violations.map((v) => v.message).join("; "));
  const { proposal } = createProposal({
    id, now: NOW, channel: "rovo", agentKey: "release-steward", requesterAccountId: "acc-mira", draft,
    ops: plan.ops, preconditions: plan.preconditions, diff: plan.diff, evidenceIds: [], knownEvidenceIds: new Set(), reason: "r",
  }, DEFAULT_POLICY, [], { on: false });
  return { ...proposal!, status: "queued" };
}

const deps = (j: FakeJira, repo = new InMemoryRepo()): ExecuteDeps => ({
  jira: j, repo, now: () => NOW, killSwitch: async () => ({ on: false }),
  attribution: { requesterAccountId: "acc-mira", agentKey: "release-steward", approvers: ["acc-alex"] },
});

const verdicts = (rs: Receipt[]) => rs.map((r) => [r.target, r.verdict]);

describe("A-49 transitions", () => {
  it("a transition that landed gets a verified receipt with the status it read back", async () => {
    const j = new FakeJira();
    const r = await executePlan(await approved(j, tr(["SHIP-3", "SHIP-9"])), deps(j));
    expect(r.outcome).toBe("executed");
    expect(verdicts(r.receipts)).toEqual([["SHIP-3", "verified"], ["SHIP-9", "verified"]]);
    expect(r.receipts[0]).toMatchObject({ index: 0, field: "status", expected: "Done", actual: "Done", at: NOW.toISOString() });
    expect(r.verification).toBe("verified");
  });

  it("Jira answered 204 but the status never changed: false_success with expected vs actual", async () => {
    const j = new FakeJira();
    const p = await approved(j, tr(["SHIP-3", "SHIP-9"]));
    j.swallowNext(1); // first write accepted with 2xx, not applied
    const r = await executePlan(p, deps(j));
    expect(r.ops.map((o) => o.result)).toEqual(["done", "done"]); // the HTTP view says all good
    expect(verdicts(r.receipts)).toEqual([["SHIP-3", "false_success"], ["SHIP-9", "verified"]]);
    expect(r.receipts[0]).toMatchObject({ expected: "Done", actual: "Resolved" });
    expect(r.receipts[0]!.detail).toMatch(/SHIP-3 status is Resolved, expected Done/);
    expect(r.verification).toBe("false_success");
  });

  it("an automation rule that moves the issue right after the write is caught", async () => {
    const j = new FakeJira();
    const p = await approved(j, tr(["SHIP-3"]));
    j.afterNextWrite(() => j.touch("SHIP-3", { status: { name: "Reopened", category: "indeterminate" } }));
    const r = await executePlan(p, deps(j));
    expect(r.receipts[0]).toMatchObject({ verdict: "false_success", expected: "Done", actual: "Reopened" });
  });
});

describe("A-49 field edits", () => {
  const cases: Array<[string, unknown, string, unknown]> = [
    ["priority", "High", "SHIP-14", "High"],
    ["assignee", "acc-sam", "SHIP-21", "acc-sam"],
    ["assignee", "unassigned", "SHIP-14", null],
    ["labels", "release-2.4, hotfix", "SHIP-14", ["hotfix", "release-2.4"]],
    ["fixVersions", "2.5", "SHIP-14", ["2.5"]],
  ];
  for (const [field, value, key, expected] of cases) {
    it(`${field}=${JSON.stringify(value)} is verified by reading ${field} back`, async () => {
      const j = new FakeJira();
      const r = await executePlan(await approved(j, edit([key], field, value)), deps(j));
      expect(r.receipts).toHaveLength(1);
      expect(r.receipts[0]).toMatchObject({ target: key, verdict: "verified", field, expected });
    });
  }

  it("a swallowed labels edit is a false_success", async () => {
    const j = new FakeJira();
    const p = await approved(j, edit(["SHIP-14"], "labels", "hotfix"));
    j.swallowNext(1);
    const r = await executePlan(p, deps(j));
    expect(r.receipts[0]).toMatchObject({ verdict: "false_success", field: "labels", expected: ["hotfix"] });
  });
});

describe("A-49 comments", () => {
  it("reads the new comment back by the id Jira returned and compares its text", async () => {
    const j = new FakeJira();
    const r = await executePlan(await approved(j, comment(["SHIP-14"])), deps(j));
    expect(r.receipts[0]).toMatchObject({ target: "SHIP-14", verdict: "verified", field: "comment", expected: "Released in 2.4", actual: "Released in 2.4" });
  });

  it("a comment id that doesn't resolve afterwards is a false_success", async () => {
    const j = new FakeJira();
    const p = await approved(j, comment(["SHIP-14"]));
    j.swallowNext(1); // 201 with an id, comment not stored
    const r = await executePlan(p, deps(j));
    expect(r.receipts[0]).toMatchObject({ verdict: "false_success", field: "comment" });
    expect(r.receipts[0]!.detail).toMatch(/not found/);
  });

  it("a 201 without a comment id can't be checked: unverifiable, never verified", async () => {
    const j = new FakeJira();
    const p = await approved(j, comment(["SHIP-14"]));
    j.omitCommentIds = true;
    const r = await executePlan(p, deps(j));
    expect(r.receipts[0]).toMatchObject({ verdict: "unverifiable" });
    expect(r.verification).toBe("unverifiable");
  });
});

describe("A-49 releases", () => {
  it("a release is verified by reading the version back", async () => {
    const j = new FakeJira();
    const r = await executePlan(await approved(j, release()), deps(j));
    expect(r.receipts[0]).toMatchObject({ target: "version:10024", verdict: "verified", field: "released", expected: true, actual: true });
  });

  it("a swallowed release is a false_success", async () => {
    const j = new FakeJira();
    const p = await approved(j, release());
    j.swallowNext(1);
    const r = await executePlan(p, deps(j));
    expect(r.receipts[0]).toMatchObject({ verdict: "false_success", expected: true, actual: false });
  });
});

describe("A-49 edge paths", () => {
  it("a read-back that throws is unverifiable; the run still finishes and the attribution is still written", async () => {
    const j = new FakeJira();
    const p = await approved(j, tr(["SHIP-3"]));
    j.afterNextWrite(() => { j.readsThrow = true; });
    const r = await executePlan(p, deps(j));
    expect(r.outcome).toBe("executed");
    expect(r.receipts[0]).toMatchObject({ verdict: "unverifiable" });
    expect(r.receipts[0]!.detail).toMatch(/read-back failed/);
    expect(j.property("SHIP-3", "countersign")).toBeTruthy();
  });

  it("an issue that is gone when read back is unverifiable, not verified", async () => {
    const j = new FakeJira();
    const p = await approved(j, tr(["SHIP-3"]));
    j.afterNextWrite(() => j.remove("SHIP-3"));
    const r = await executePlan(p, deps(j));
    expect(r.receipts[0]).toMatchObject({ verdict: "unverifiable" });
  });

  it("failed and stale ops get no receipt; a rerun doesn't re-check ops done earlier", async () => {
    const j = new FakeJira();
    const repo = new InMemoryRepo();
    const p = await approved(j, tr(["SHIP-3", "SHIP-9"]));
    j.failNext(1, 503);
    const first = await executePlan(p, deps(j, repo));
    expect(verdicts(first.receipts)).toEqual([["SHIP-9", "verified"]]);
    const second = await executePlan(p, deps(j, repo));
    expect(second.ops.map((o) => o.result)).toEqual(["done", "already_done"]);
    expect(verdicts(second.receipts)).toEqual([["SHIP-3", "verified"]]);
  });

  it("no writes means verification none", async () => {
    const j = new FakeJira();
    const p = await approved(j, tr(["SHIP-3"]));
    j.touch("SHIP-3", { status: { name: "In Progress", category: "indeterminate" } });
    const r = await executePlan(p, deps(j));
    expect(r.outcome).toBe("stale");
    expect(r.receipts).toEqual([]);
    expect(r.verification).toBe("none");
  });

  it("ledger receipts clip long text (a long comment never bloats the hashed entry)", () => {
    const long = "x".repeat(1000);
    const [c] = ledgerReceipts([{ index: 0, target: "SHIP-14", verdict: "false_success", field: "comment", expected: long, actual: null, at: NOW.toISOString() }]);
    expect((c!.expected as string).length).toBe(300);
    expect(c!.actual).toBeNull();
  });

  it("summarize: false_success beats unverifiable beats verified", () => {
    const rc = (verdict: Receipt["verdict"]): Receipt => ({ index: 0, target: "SHIP-1", verdict, at: NOW.toISOString() });
    expect(summarize([])).toBe("none");
    expect(summarize([rc("verified"), rc("verified")])).toBe("verified");
    expect(summarize([rc("verified"), rc("unverifiable")])).toBe("unverifiable");
    expect(summarize([rc("unverifiable"), rc("false_success"), rc("verified")])).toBe("false_success");
  });
});

describe("A-50 the attribution write is checked", () => {
  it("a failed attribution property write is reported on the op instead of being dropped", async () => {
    const j = new FakeJira();
    const p = await approved(j, tr(["SHIP-3"]));
    j.propertyStatus = 403;
    const r = await executePlan(p, deps(j));
    expect(r.outcome).toBe("executed"); // the approved change itself landed
    expect(r.ops[0]).toMatchObject({ result: "done", attribution: { ok: false, status: 403 } });
    expect(r.receipts[0]!.verdict).toBe("verified");
  });

  it("a written attribution is reported ok", async () => {
    const j = new FakeJira();
    const r = await executePlan(await approved(j, tr(["SHIP-3"])), deps(j));
    expect(r.ops[0]).toMatchObject({ attribution: { ok: true, status: 200 } });
  });
});

describe("A-49 through the service: ledger, status and agent answer", () => {
  const { mira, alex } = SHIP_USERS;
  const as = (u: { accountId: string }) => ({ principal: { accountId: u.accountId } });
  function setup() {
    const jira = new FakeJira();
    const repo = new InMemoryRepo();
    let t = NOW.getTime();
    const svc = new Countersign({ jira, repo, now: () => new Date((t += 1000)), enqueue: async () => {} });
    const h = makeHandlers(() => svc);
    const ev = (keys: string[]) => readiness(shipIssues().filter((i) => keys.includes(i.key)), "2.4").evidenceIds.join(",");
    return { jira, repo, svc, h, ev };
  }
  async function run(s: ReturnType<typeof setup>, sabotage?: () => void) {
    const r = await s.h.actions.proposeTransition({ issueKeys: "SHIP-3,SHIP-9", toStatus: "Done", evidenceIds: s.ev(["SHIP-3", "SHIP-9"]) }, as(mira));
    await s.h.resolvers.approve!({ payload: { proposalId: r.proposal!.id }, context: { accountId: alex.accountId } });
    sabotage?.();
    await s.h.consumer({ body: { proposalId: r.proposal!.id } });
    return r.proposal!.id;
  }

  it("verified: the executed ledger entry carries the receipts; no extra event", async () => {
    const s = setup();
    const id = await run(s);
    const log = await s.repo.ledger.all();
    expect(log.map((e) => e.event)).toEqual(["proposed", "approved", "queued", "executed"]);
    expect(log[3]!.data).toMatchObject({ verification: "verified", receipts: [{ t: "SHIP-3", v: "verified" }, { t: "SHIP-9", v: "verified" }] });
    expect(await s.repo.getResult(id)).toMatchObject({ verification: "verified" });
    expect(verifyChain(log, await s.repo.ledger.anchor()).ok).toBe(true);
  });

  it("false_success: a separate ledger event, the stored result and the agent's status answer all say so", async () => {
    const s = setup();
    const id = await run(s, () => s.jira.swallowNext(1));
    const log = await s.repo.ledger.all();
    expect(log.map((e) => e.event)).toEqual(["proposed", "approved", "queued", "executed", "false_success"]);
    expect(log[4]!.data).toMatchObject({ receipts: [{ t: "SHIP-3", v: "false_success", expected: "Done", actual: "Resolved" }] });
    expect(verifyChain(log, await s.repo.ledger.anchor()).ok).toBe(true);
    expect(await s.repo.getResult(id)).toMatchObject({ verification: "false_success" });
    const st = await s.h.actions.getProposalStatus({ proposalId: id }, as(mira));
    expect(st.message).toMatch(/didn't stick on SHIP-3/);
  });

  it("the queue rows carry the receipts for the detail page; a verified run's status says it was read back", async () => {
    const bad = setup();
    const id = await run(bad, () => bad.jira.swallowNext(1));
    const [row] = await bad.svc.queueView(mira.accountId, {});
    expect(row!.id).toBe(id);
    expect(row!.readBack).toMatchObject({ verification: "false_success", receipts: [{ target: "SHIP-3", verdict: "false_success" }, { target: "SHIP-9", verdict: "verified" }] });
    const good = setup();
    const gid = await run(good);
    expect((await good.h.actions.getProposalStatus({ proposalId: gid }, as(mira))).message).toMatch(/done: the change was made in Jira\. Read back from Jira: all 2 changes are in place\./);
  });
});
