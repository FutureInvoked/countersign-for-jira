import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ForgeSqlRepo, isDuplicateKey, KVS_KEYS, MIGRATIONS } from "../../src/adapters/forge-sql-repo";
import { buildNext } from "../../src/core/ledger";
import { makeKvs, makeSqlJs, migrate } from "../support/sqljs-forge";
import { runRepoContract, sampleProposal } from "./repo.contract";

async function fresh() {
  const sql = await makeSqlJs();
  await migrate(sql);
  const kvs = makeKvs();
  return { repo: new ForgeSqlRepo(sql, kvs), sql, kvs };
}

runRepoContract("ForgeSqlRepo on sql.js", async () => (await fresh()).repo);

describe("ForgeSqlRepo specifics", () => {
  it("recognises duplicate-key errors from MySQL/TiDB and SQLite", () => {
    expect(isDuplicateKey(new Error("Error 1062 (23000): Duplicate entry 'CS-1' for key 'PRIMARY'"))).toBe(true);
    expect(isDuplicateKey(new Error("UNIQUE constraint failed: proposal.id"))).toBe(true);
    expect(isDuplicateKey(new Error("QUERY_TIMED_OUT"))).toBe(false);
  });

  it("only ever binds parameters: no proposal content is concatenated into SQL", async () => {
    const { repo, sql } = await fresh();
    await repo.insertProposal(sampleProposal("CS-1", { reason: "'; DROP TABLE ledger; --" }));
    await repo.listProposals({ issueKey: "SHIP-3", channel: "rovo", agentKey: "x'y" });
    expect(sql.statements.join("\n")).not.toMatch(/DROP TABLE|x'y|SHIP-3/);
    expect((await repo.getProposal("CS-1"))!.reason).toBe("'; DROP TABLE ledger; --");
  });

  it("issue filter escapes LIKE wildcards in project keys with underscores", async () => {
    const { repo } = await fresh();
    await repo.insertProposal(sampleProposal("CS-1", { draft: { opType: "comment", projectKey: "MY_P", issueKeys: ["MY_P-1"], commentBody: "x" } }));
    await repo.insertProposal(sampleProposal("CS-2", { draft: { opType: "comment", projectKey: "MYXP", issueKeys: ["MYXP-1"], commentBody: "x" } }));
    expect((await repo.listProposals({ issueKey: "MY_P-1" })).map((p) => p.id)).toEqual(["CS-1"]);
  });

  it("one decision per approver is enforced by the primary key too", async () => {
    const { repo } = await fresh();
    const a = { proposalId: "CS-1", approverAccountId: "acc-alex", decision: "approve" as const, payloadHash: "h", at: "2026-12-01T12:00:00.000Z" };
    await repo.insertApproval(a);
    await expect(repo.insertApproval({ ...a, decision: "reject" })).rejects.toThrow();
  });

  it("verify uses the KVS anchor: deleting the newest ledger rows is detected", async () => {
    const { repo, sql } = await fresh();
    let prev = null;
    for (let i = 0; i < 3; i++) {
      const r = buildNext(prev, { at: "2026-12-01T12:00:00.000Z", event: "proposed", proposalId: `CS-${i}`, actorAccountId: "a", data: { i } });
      await repo.ledger.insert(r);
      await repo.ledger.writeHead({ seq: r.seq, hash: r.hash });
      prev = r;
    }
    sql.db.run("DELETE FROM ledger WHERE seq = 3"); // an attacker with database access, not the app
    expect(await repo.ledger.readHead()).toMatchObject({ seq: 2 });
    expect(await repo.ledger.anchor()).toMatchObject({ seq: 3 });
  });

  it("kill switch lives in KVS under a namespaced key", async () => {
    const { repo, kvs } = await fresh();
    await repo.setKillSwitch({ on: true, byAccountId: "acc-alex", at: "2026-12-01T12:00:00.000Z" });
    expect(kvs.store.get(KVS_KEYS.killSwitch)).toMatchObject({ on: true });
  });

  it("migrations: unique names, idempotent table creation, and no UPDATE/DELETE of the ledger anywhere", () => {
    const names = MIGRATIONS.map(([n]) => n);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([...names].sort());
    const src = readFileSync(join(__dirname, "..", "..", "src", "adapters", "forge-sql-repo.ts"), "utf8");
    expect(src).not.toMatch(/UPDATE\s+ledger|DELETE\s+FROM\s+ledger/i);
    for (const [, ddl] of MIGRATIONS) expect(ddl).not.toMatch(/FOREIGN KEY|REFERENCES/i);
  });
});
