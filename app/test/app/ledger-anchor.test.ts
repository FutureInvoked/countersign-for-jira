/**
 * F-05 (adversarial review 2026-11-10, R-04): the KVS anchor must not follow a rewritten or truncated
 * SQL ledger. An append (or the hourly re-anchor) moves the anchor only while the stored chain still
 * holds the anchored entry; otherwise the event is still recorded, but Verify keeps reporting the break.
 * F-13: the ledger is read in pages, so no single SQL statement returns the whole table.
 */
import { describe, expect, it } from "vitest";
import { FakeJira } from "../../src/adapters/fake-jira";
import { ForgeSqlRepo, LEDGER_PAGE } from "../../src/adapters/forge-sql-repo";
import { makeHandlers } from "../../src/app/handlers";
import { Countersign } from "../../src/app/service";
import { buildNext, type LedgerHead, type LedgerRecord } from "../../src/core/ledger";
import { SHIP_USERS } from "../../src/fixtures/ship";
import { makeKvs, makeSqlJs, migrate } from "../support/sqljs-forge";

const { mira, alex } = SHIP_USERS;
const as = (u: { accountId: string }) => ({ principal: { accountId: u.accountId } });
const ui = (u: { accountId: string }) => ({ accountId: u.accountId });

async function setup() {
  const sql = await makeSqlJs();
  await migrate(sql);
  const kvs = makeKvs();
  const repo = new ForgeSqlRepo(sql, kvs);
  let t = new Date("2026-12-01T12:00:00Z").getTime();
  const svc = new Countersign({ jira: new FakeJira(), repo, now: () => new Date((t += 1000)), enqueue: async () => {} });
  const h = makeHandlers(() => svc);
  // proposed, approved, queued, executed
  const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done", context: { agentId: "a" } }, as(mira));
  await h.resolvers.approve!({ payload: { proposalId: r.proposal!.id }, context: ui(alex) });
  await svc.execute(r.proposal!.id);
  expect(await svc.verifyLedger()).toMatchObject({ ok: true, count: 4 });
  return { sql, kvs, repo, svc, h };
}

describe("F-05 the anchor does not follow a tampered SQL ledger (R-04 fixed)", () => {
  it("F-05 rewrite: re-chained history stays broken however many events are appended later", async () => {
    const { sql, repo, svc, h } = await setup();
    const anchorBefore = await repo.ledger.anchor();

    // Someone with SQL access (not KVS) rewrites who approved, then re-chains every row.
    const rows = await repo.ledger.all();
    let prev: LedgerHead | null = null;
    const forged: LedgerRecord[] = rows.map((row) => {
      const rec = buildNext(prev, { at: row.at, event: row.event, proposalId: row.proposalId, actorAccountId: row.event === "approved" ? "acc-someone-else" : row.actorAccountId, data: row.data });
      prev = { seq: rec.seq, hash: rec.hash };
      return rec;
    });
    sql.db.run("DELETE FROM ledger");
    for (const f of forged) await repo.ledger.insert(f);
    expect((await svc.verifyLedger()).ok).toBe(false);

    for (const k of ["SHIP-901", "SHIP-902", "SHIP-903"]) await h.actions.proposeTransition({ issueKeys: k, toStatus: "Done" }, as(mira));
    await svc.housekeeping(); // the hourly re-anchor must not move it either

    const v = await svc.verifyLedger();
    expect(v.ok).toBe(false);
    expect(v.firstBadSeq).toBe(anchorBefore!.seq);
    expect(await repo.ledger.anchor()).toEqual(anchorBefore);
    // the events are still recorded (nothing lost, proposals not blocked)
    expect((await repo.ledger.all()).map((e) => e.event)).toEqual(["proposed", "approved", "queued", "executed", "policy_blocked", "policy_blocked", "policy_blocked"]);
  });

  it("F-05 truncation: dropping the last 2 entries stays broken after 3 new events and housekeeping", async () => {
    const { sql, repo, svc, h } = await setup();
    sql.db.run("DELETE FROM ledger WHERE seq > 2"); // the "queued" and "executed" records vanish
    expect((await svc.verifyLedger()).ok).toBe(false);
    for (const k of ["SHIP-901", "SHIP-902", "SHIP-903"]) await h.actions.proposeTransition({ issueKeys: k, toStatus: "Done" }, as(mira));
    await svc.housekeeping();
    const v = await svc.verifyLedger();
    expect(v.ok).toBe(false);
    expect(v.firstBadSeq).toBe(4);
    expect(await repo.ledger.anchor()).toMatchObject({ seq: 4 });
    expect((await repo.ledger.all()).map((e) => e.event)).toEqual(["proposed", "approved", "policy_blocked", "policy_blocked", "policy_blocked"]);
  });

  it("F-05 truncation without new events: anchor ahead of the table is reported as truncated", async () => {
    const { sql, svc } = await setup();
    sql.db.run("DELETE FROM ledger WHERE seq = 4");
    expect(await svc.verifyLedger()).toMatchObject({ ok: false, count: 3, firstBadSeq: 4 });
    expect((await svc.verifyLedger()).error).toMatch(/truncated/);
  });

  it("F-05 an anchor one behind the table (anchor write lost) is intact, says so, and catches up on the next append", async () => {
    const { kvs, repo, svc, h } = await setup();
    const rows = await repo.ledger.all();
    // Simulate: the insert of seq 4 succeeded but the anchor write did not (or a slower writer set it back).
    kvs.store.set("countersign:ledgerHead", { seq: 3, hash: rows[2]!.hash });
    const v = await svc.verifyLedger();
    expect(v).toMatchObject({ ok: true, count: 4, unanchored: 1 });
    await h.actions.proposeTransition({ issueKeys: "SHIP-901", toStatus: "Done" }, as(mira));
    expect(await repo.ledger.anchor()).toEqual({ seq: 5, hash: (await repo.ledger.all())[4]!.hash });
    expect(await svc.verifyLedger()).toMatchObject({ ok: true, count: 5 });
    expect((await svc.verifyLedger()).unanchored).toBeUndefined();
  });

  it("F-05 an anchor behind the table does not hide a rewrite of the anchored entry", async () => {
    const { kvs, sql, repo, svc } = await setup();
    const rows = await repo.ledger.all();
    kvs.store.set("countersign:ledgerHead", { seq: 3, hash: rows[2]!.hash });
    // re-forge everything from seq 2 on: the chain links, but seq 3 no longer has the anchored hash
    sql.db.run("DELETE FROM ledger WHERE seq >= 2");
    let prev: LedgerHead = { seq: 1, hash: rows[0]!.hash };
    for (const row of rows.slice(1)) {
      const rec = buildNext(prev, { ...row, actorAccountId: "acc-forger" });
      await repo.ledger.insert(rec);
      prev = { seq: rec.seq, hash: rec.hash };
    }
    expect(await svc.verifyLedger()).toMatchObject({ ok: false, firstBadSeq: 3 });
  });

  it("F-05 export carries the anchor, not the SQL tip", async () => {
    const { sql, svc, repo } = await setup();
    const anchor = await repo.ledger.anchor();
    sql.db.run("DELETE FROM ledger WHERE seq = 4");
    const e = await svc.exportLedger(alex.accountId);
    expect(e).toMatchObject({ ok: true, head: anchor });
  });
});

describe("F-13 the ledger is read in pages", () => {
  it("F-13 all() never selects more than one page per statement and returns every entry in order", async () => {
    const sql = await makeSqlJs();
    await migrate(sql);
    const repo = new ForgeSqlRepo(sql, makeKvs());
    const n = LEDGER_PAGE * 2 + 1;
    let prev: LedgerHead | null = null;
    sql.db.run("BEGIN");
    for (let i = 0; i < n; i++) {
      const rec = buildNext(prev, { at: "2026-12-01T12:00:00.000Z", event: "proposed", proposalId: `CS-${i}`, actorAccountId: "a", data: { i } });
      await repo.ledger.insert(rec);
      prev = { seq: rec.seq, hash: rec.hash };
    }
    sql.db.run("COMMIT");
    await repo.ledger.writeHead(prev!);
    sql.statements.length = 0;
    const all = await repo.ledger.all();
    expect(all.map((r) => r.seq)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    const selects = sql.statements.filter((q) => /^\s*select/i.test(q) && /from ledger/i.test(q));
    expect(selects).toHaveLength(3);
    for (const q of selects) expect(q).toMatch(new RegExp(`LIMIT ${LEDGER_PAGE}\\b`));
  });

  it("F-13 verifyLedger and exportLedger work across page boundaries", async () => {
    const sql = await makeSqlJs();
    await migrate(sql);
    const kvs = makeKvs();
    const repo = new ForgeSqlRepo(sql, kvs);
    let t = new Date("2026-12-01T12:00:00Z").getTime();
    const svc = new Countersign({ jira: new FakeJira(), repo, now: () => new Date((t += 1000)), enqueue: async () => {} });
    for (let i = 0; i < LEDGER_PAGE + 3; i++) await svc.setKillSwitch(alex.accountId, i % 2 === 0);
    expect(await svc.verifyLedger()).toMatchObject({ ok: true, count: LEDGER_PAGE + 3 });
    const e = await svc.exportLedger(alex.accountId);
    expect(e.jsonl!.split("\n").filter(Boolean)).toHaveLength(LEDGER_PAGE + 3);
  });
});
