/**
 * A run owns its proposal (review 2026-11-10, F-01 to F-03):
 *   - a second queue event while a run is live is skipped (lease on "executing");
 *   - a dead run is taken over once, after the lease expires, and never re-sends a write whose
 *     outcome is unknown;
 *   - a kill switch flipped mid-run ledgers what was written and re-queues the rest.
 */
import { describe, expect, it } from "vitest";
import { FakeJira } from "../../src/adapters/fake-jira";
import { InMemoryRepo } from "../../src/adapters/in-memory-repo";
import { makeHandlers } from "../../src/app/handlers";
import { Countersign, EXECUTION_LEASE_MS } from "../../src/app/service";
import { verifyChain } from "../../src/core/ledger";
import { SHIP_USERS } from "../../src/fixtures/ship";

const { mira, alex } = SHIP_USERS;
const as = (u: { accountId: string }) => ({ principal: { accountId: u.accountId } });
const ui = (u: { accountId: string }) => ({ accountId: u.accountId });

function setup() {
  const jira = new FakeJira();
  const repo = new InMemoryRepo();
  let t = new Date("2026-12-01T12:00:00Z").getTime();
  const queued: string[] = [];
  const svc = new Countersign({ jira, repo, now: () => new Date((t += 1000)), enqueue: async (id) => void queued.push(id) });
  const h = makeHandlers(() => svc);
  const advance = (ms: number) => void (t += ms);
  const events = async (id: string) => (await repo.ledger.all()).filter((e) => e.proposalId === id).map((e) => e.event);
  return { jira, repo, svc, h, queued, advance, events };
}

async function queuedComment(s: ReturnType<typeof setup>) {
  const r = await s.h.actions.proposeComment({ issueKey: "SHIP-14", body: "Deferred to 2.5", context: { agentId: "a" } }, as(mira));
  return r.proposal!.id;
}

async function queuedTransition(s: ReturnType<typeof setup>, keys = "SHIP-3, SHIP-9") {
  const r = await s.h.actions.proposeTransition({ issueKeys: keys, toStatus: "Done", context: { agentId: "a" } }, as(mira));
  await s.h.resolvers.approve!({ payload: { proposalId: r.proposal!.id }, context: ui(alex) });
  return r.proposal!.id;
}

describe("F-01 one run at a time", () => {
  it("a second queue event during a live run is skipped: one comment, one executed entry", async () => {
    const s = setup();
    const id = await queuedComment(s);
    const realSend = s.jira.send.bind(s.jira);
    let second: unknown;
    s.jira.send = async (op) => {
      if (second === undefined && op.path.endsWith("/comment")) second = await s.svc.execute(id);
      return realSend(op);
    };
    const first = await s.svc.execute(id);
    expect(first.outcome).toBe("executed");
    expect(second).toMatchObject({ outcome: "skipped" });
    expect(s.jira.comments("SHIP-14")).toHaveLength(1);
    expect((await s.events(id)).filter((e) => e === "executed")).toHaveLength(1);
  });

  it("an event after the run finished is skipped too", async () => {
    const s = setup();
    const id = await queuedComment(s);
    await s.svc.execute(id);
    expect(await s.svc.execute(id)).toMatchObject({ outcome: "skipped" });
    expect(s.jira.comments("SHIP-14")).toHaveLength(1);
  });
});

describe("F-03 a dead run is taken over once, and unknown writes are not sent again", () => {
  const crashOnce = (repo: InMemoryRepo) => {
    const real = repo.finishOp.bind(repo);
    let crashed = false;
    repo.finishOp = async (...a: Parameters<InMemoryRepo["finishOp"]>) => {
      if (!crashed) {
        crashed = true;
        throw new Error("SQL timeout");
      }
      return real(...a);
    };
  };

  it("comment: the retry inside the lease is skipped; after the lease the comment is NOT re-posted and the run fails loudly", async () => {
    const s = setup();
    const id = await queuedComment(s);
    crashOnce(s.repo);
    await expect(s.svc.execute(id)).rejects.toThrow("SQL timeout");
    expect((await s.repo.getProposal(id))!.status).toBe("executing");

    expect(await s.svc.execute(id)).toMatchObject({ outcome: "skipped" }); // Forge's quick retry
    s.advance(EXECUTION_LEASE_MS + 60_000);
    const r = await s.svc.execute(id);
    expect(s.jira.comments("SHIP-14")).toHaveLength(1);
    expect(r.outcome).toBe("failed");
    expect((r as { ops: Array<{ result: string; detail?: string }> }).ops[0]).toMatchObject({ result: "failed" });
    expect((r as { ops: Array<{ detail?: string }> }).ops[0]!.detail).toMatch(/not sent again/);
    expect((await s.repo.getProposal(id))!.status).toBe("failed");
    expect(await s.events(id)).toContain("failed");
  });

  it("transition: after the lease the write is confirmed by read-back, not repeated", async () => {
    const s = setup();
    const id = await queuedTransition(s, "SHIP-3");
    crashOnce(s.repo);
    await expect(s.svc.execute(id)).rejects.toThrow("SQL timeout");
    s.advance(EXECUTION_LEASE_MS + 60_000);
    const r = await s.svc.execute(id);
    expect(r.outcome).toBe("executed");
    expect(s.jira.writes.filter((w) => w.path.endsWith("/transitions"))).toHaveLength(1);
    expect((await s.repo.getProposal(id))!.status).toBe("executed");
  });

  it("a run that died BEFORE its write (claim only) sends it on takeover", async () => {
    const s = setup();
    const id = await queuedTransition(s, "SHIP-3");
    const realSend = s.jira.send.bind(s.jira);
    let died = false;
    s.jira.send = async (op) => {
      if (!died) {
        died = true;
        throw new Error("network down");
      }
      return realSend(op);
    };
    await expect(s.svc.execute(id)).rejects.toThrow("network down");
    s.advance(EXECUTION_LEASE_MS + 60_000);
    expect((await s.svc.execute(id)).outcome).toBe("executed");
    expect(s.jira.writes.filter((w) => w.path.endsWith("/transitions"))).toHaveLength(1);
  });

  it("two takeover attempts after the lease: only one runs", async () => {
    const s = setup();
    const id = await queuedTransition(s, "SHIP-3");
    crashOnce(s.repo);
    await expect(s.svc.execute(id)).rejects.toThrow();
    s.advance(EXECUTION_LEASE_MS + 60_000);
    const [a, b] = await Promise.all([s.svc.execute(id), s.svc.execute(id)]);
    expect([a.outcome, b.outcome].sort()).toEqual(["executed", "skipped"]);
  });

  it("housekeeping re-pushes a run stuck in 'executing' only after the lease", async () => {
    const s = setup();
    const id = await queuedComment(s);
    crashOnce(s.repo);
    await expect(s.svc.execute(id)).rejects.toThrow();
    s.queued.length = 0;
    expect((await s.svc.housekeeping()).requeued).toEqual([]);
    s.advance(EXECUTION_LEASE_MS + 60_000);
    expect((await s.svc.housekeeping()).requeued).toEqual([id]);
    expect(s.queued).toEqual([id]);
  });
});

describe("F-02 kill switch flipped mid-run", () => {
  it("ledgers what was written, stores the partial result, re-queues, and finishes after resume without repeating", async () => {
    const s = setup();
    const id = await queuedTransition(s);
    s.jira.afterNextWrite(() => void s.repo.setKillSwitch({ on: true }));
    const run = await s.svc.execute(id);
    expect(run.outcome).toBe("aborted");

    expect((await s.repo.getProposal(id))!.status).toBe("queued");
    const ledger = (await s.repo.ledger.all()).filter((e) => e.proposalId === id);
    const aborted = ledger.at(-1)!;
    expect(aborted.event).toBe("aborted");
    expect(aborted.data).toMatchObject({ reason: "kill_switch", ops: [{ i: 0, t: "SHIP-3", r: "done" }] });
    expect(await s.repo.getResult(id)).toMatchObject({ outcome: "aborted" });

    // still paused: the watchdog's event leaves it queued and writes nothing
    expect((await s.svc.execute(id)).outcome).toBe("aborted");
    expect(s.jira.writes.filter((w) => w.path.endsWith("/transitions"))).toHaveLength(1);

    await s.repo.setKillSwitch({ on: false });
    const done = await s.svc.execute(id);
    expect(done.outcome).toBe("executed");
    expect((done as { ops: Array<{ result: string }> }).ops.map((o) => o.result)).toEqual(["already_done", "done"]);
    expect(s.jira.writes.filter((w) => w.path.endsWith("/transitions"))).toHaveLength(2);
    expect(await s.events(id)).toEqual(["proposed", "approved", "queued", "aborted", "executed"]);
    expect(verifyChain(await s.repo.ledger.all(), await s.repo.ledger.anchor()).ok).toBe(true);
  });
});
