import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { FakeJira } from "../../src/adapters/fake-jira";
import { InMemoryRepo } from "../../src/adapters/in-memory-repo";
import { makeHandlers } from "../../src/app/handlers";
import { Countersign } from "../../src/app/service";
import { verifyChain } from "../../src/core/ledger";
import { SHIP_USERS } from "../../src/fixtures/ship";

// index.ts imports the Forge runtime modules at load time; stand them in so the wiring can be checked offline.
const pushed: unknown[] = [];
vi.mock("@forge/events", () => ({ Queue: class { constructor(public opts: { key: string }) {} async push(e: unknown) { pushed.push({ queue: this.opts.key, e }); return { jobId: "j" }; } } }));
vi.mock("@forge/resolver", () => ({ default: class { defs: Record<string, unknown> = {}; define(k: string, f: unknown) { this.defs[k] = f; return this; } getDefinitions() { return this.defs; } } }));
vi.mock("@forge/sql", () => ({ default: { prepare: () => ({ bindParams: () => ({ execute: async () => ({ rows: [] }) }) }) }, migrationRunner: { enqueue() { return this; }, run: async () => [] } }));
vi.mock("@forge/kvs", () => ({ kvs: { get: async () => undefined, set: async () => undefined } }));
vi.mock("@forge/api", () => ({ default: { asApp: () => ({}), asUser: () => ({}) }, route: () => ({}) }));

const APP = join(__dirname, "..", "..");
const manifest = parse(readFileSync(join(APP, "manifest.yml"), "utf8"));

describe("src/index.ts exports every handler the manifest names", () => {
  it("one export per function handler, and the resolver defines every UI call", async () => {
    const index = await import("../../src/index");
    for (const f of manifest.modules.function as Array<{ key: string; handler: string }>) {
      const name = f.handler.split(".")[1]!;
      expect(typeof (index as Record<string, unknown>)[name], `${f.key} → ${f.handler}`).toMatch(/function|object/);
    }
    const defs = (index as unknown as { resolver: Record<string, unknown> }).resolver;
    for (const name of ["queue", "approve", "reject", "verifyLedger", "exportLedger", "policyView", "savePolicy", "setKillSwitch"]) {
      expect(typeof defs[name], name).toBe("function");
    }
  });

  it("enqueueMigration pushes onto the migration queue", async () => {
    const index = await import("../../src/index");
    await index.enqueueMigration();
    expect(pushed).toContainEqual(expect.objectContaining({ queue: "schema-migration-queue" }));
  });
});

function setup(now: { t: number }) {
  const jira = new FakeJira();
  const repo = new InMemoryRepo();
  const svc = new Countersign({ jira, repo, now: () => new Date(now.t), enqueue: async () => undefined });
  return { jira, repo, svc, h: makeHandlers(() => svc) };
}

describe("policyView resolver", () => {
  it("returns policy, kill switch and whether the viewer is a Jira admin", async () => {
    const { h } = setup({ t: Date.parse("2026-12-01T12:00:00Z") });
    const asAlex = (await h.resolvers.policyView!({ context: { accountId: SHIP_USERS.alex.accountId } })) as { isAdmin: boolean; policy: { version: number }; killSwitch: { on: boolean } };
    expect(asAlex).toMatchObject({ isAdmin: true, policy: { version: 1 }, killSwitch: { on: false } });
    expect(((await h.resolvers.policyView!({ context: { accountId: SHIP_USERS.mira.accountId } })) as { isAdmin: boolean }).isAdmin).toBe(false);
  });
});

describe("A-43 housekeeping", () => {
  it("expires pending and approved proposals past their TTL, ledgers each, and leaves fresh ones alone", async () => {
    const now = { t: Date.parse("2026-12-01T12:00:00Z") };
    const { h, repo, svc } = setup(now);
    const old = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, { principal: { accountId: SHIP_USERS.mira.accountId } });
    now.t += 25 * 3_600_000;
    const fresh = await h.actions.proposeTransition({ issueKeys: "SHIP-9", toStatus: "Done" }, { principal: { accountId: SHIP_USERS.mira.accountId } });
    const r = await svc.housekeeping();
    expect(r.expired).toEqual([old.proposal!.id]);
    expect((await repo.getProposal(old.proposal!.id))!.status).toBe("expired");
    expect((await repo.getProposal(fresh.proposal!.id))!.status).toBe("pending");
    expect((await repo.ledger.all()).map((e) => e.event)).toContain("expired");
    expect(verifyChain(await repo.ledger.all(), await repo.ledger.anchor()).ok).toBe(true);
    expect((await svc.housekeeping()).expired).toEqual([]); // idempotent: a double run changes nothing
  });

  it("re-anchors the ledger head forward (never backward)", async () => {
    const { repo, svc } = setup({ t: Date.parse("2026-12-01T12:00:00Z") });
    await svc.setKillSwitch(SHIP_USERS.alex.accountId, true);
    await svc.setKillSwitch(SHIP_USERS.alex.accountId, false);
    const r = await svc.housekeeping();
    expect(r.checkpoint).toEqual(await repo.ledger.readHead());
    expect(await repo.ledger.anchor()).toEqual(await repo.ledger.readHead());
  });
});

describe("D3 housekeeping re-queues stuck executions", () => {
  it("re-pushes proposals queued for more than 5 minutes, not fresh ones; the executor stays idempotent", async () => {
    const now = { t: Date.parse("2026-12-01T12:00:00Z") };
    const jira = new FakeJira();
    const repo = new InMemoryRepo();
    const pushed: string[] = [];
    const svc = new Countersign({ jira, repo, now: () => new Date(now.t), enqueue: async (id) => void pushed.push(id) });
    const h = makeHandlers(() => svc);
    const c = await h.actions.proposeComment({ issueKey: "SHIP-14", body: "x" }, { principal: { accountId: SHIP_USERS.mira.accountId } });
    expect(pushed).toEqual([c.proposal!.id]); // first push (imagine the event is lost)
    now.t += 2 * 60_000;
    expect((await svc.housekeeping()).requeued).toEqual([]); // too fresh
    now.t += 4 * 60_000;
    const r = await svc.housekeeping();
    expect(r.requeued).toEqual([c.proposal!.id]);
    expect(pushed).toEqual([c.proposal!.id, c.proposal!.id]);
    await h.consumer({ body: { proposalId: c.proposal!.id } });
    await h.consumer({ body: { proposalId: c.proposal!.id } }); // duplicate delivery: harmless
    expect(jira.comments("SHIP-14")).toHaveLength(1);
    expect((await svc.housekeeping()).requeued).toEqual([]); // executed now, nothing to re-push
  });
});
