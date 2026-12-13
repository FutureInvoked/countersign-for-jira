/**
 * Forge entry points. Every `handler: index.<name>` in manifest.yml is exported here
 * (test/app/wiring.test.ts checks it). All logic lives in src/app (service + handlers) and
 * src/core; this file only builds the Forge adapters per invocation.
 */
import { kvs } from "@forge/kvs";
import { Queue } from "@forge/events";
import Resolver from "@forge/resolver";
import sql, { migrationRunner } from "@forge/sql";
import { ForgeJiraClient } from "./adapters/forge-jira";
import { ForgeSqlRepo, MIGRATIONS, type KvsLike, type SqlLike } from "./adapters/forge-sql-repo";
import { retrying, withSchema } from "./adapters/schema-guard";
import { makeHandlers } from "./app/handlers";
import { Countersign } from "./app/service";

const executeQueue = new Queue({ key: "execute-proposal" });
const migrationQueue = new Queue({ key: "schema-migration-queue" });

// enqueue() appends to the shared runner, so register each migration exactly once per runtime.
const schemaRunner = MIGRATIONS.reduce((r, [name, ddl]) => r.enqueue(name, ddl), migrationRunner);

async function migrateOnce(): Promise<string[]> {
  const applied = await schemaRunner.run();
  if (applied.length) console.log(`countersign: applied migrations ${applied.join(", ")}`);
  return applied;
}

/** SQL with the schema guaranteed: migrations run once per runtime before the first statement. */
// Four tries, 1.5 s apart: well inside the 25 s resolver limit, and enough for a concurrent run to finish.
const guardedSql = withSchema(sql as unknown as SqlLike, retrying(migrateOnce, { attempts: 4, delayMs: 1500 }));
const repo = () => new ForgeSqlRepo(guardedSql, kvs as unknown as KvsLike);
const service = (actorAccountId: string) =>
  new Countersign({
    jira: new ForgeJiraClient(actorAccountId),
    repo: repo(),
    now: () => new Date(),
    enqueue: async (proposalId) => {
      // No `concurrency` option: on the site, the second of two events pushed in the same second was delayed
      // ~12 min (CS-2, CS-4). Double execution is prevented by the queued→executing compare-and-set and the
      // lease on "executing" (service.execute).
      await executeQueue.push({ body: { proposalId } });
    },
  });

const h = makeHandlers(service, "rovo");

// Rovo actions (also exposed as MCP tools through rovo:mcp)
export const getReleaseReadiness = h.actions.getReleaseReadiness;
export const getProposalStatus = h.actions.getProposalStatus;
export const proposeTransition = h.actions.proposeTransition;
export const proposeEditFields = h.actions.proposeEditFields;
export const proposeComment = h.actions.proposeComment;
export const proposeReleaseVersion = h.actions.proposeReleaseVersion;

// UI Kit resolvers (global page, issue panel, admin page)
const resolverDefs = new Resolver();
for (const [name, fn] of Object.entries(h.resolvers)) resolverDefs.define(name, fn as never);
export const resolver = resolverDefs.getDefinitions();

// Async execution queue
export const executeProposal = async (event: { body?: { proposalId?: unknown } }) => {
  const r = await h.consumer(event);
  console.log(`countersign: execute ${String(event?.body?.proposalId)} → ${(r as { outcome: string }).outcome}`);
  return r;
};

// Hourly housekeeping (expiry + ledger anchor)
export const housekeeping = async () => {
  const r = await h.housekeeping();
  console.log(`countersign: housekeeping expired=${r.expired.length} requeued=${r.requeued.join(",") || 0} head=${r.checkpoint?.seq ?? 0}`);
  return r;
};

// Schema migrations: install/upgrade trigger → queue → consumer (docs: storage-reference/sql-api-schema)
export const enqueueMigration = async () => {
  console.log("countersign: install/upgrade event, queueing migrations");
  await migrationQueue.push({ body: {} });
};

export const runMigration = async () => {
  console.log("countersign: migration consumer started");
  const deadline = Date.now() + 60_000;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      return await migrateOnce();
    } catch (e) {
      last = e;
      console.warn(`countersign: migration attempt failed: ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, 2_000));
    }
  }
  throw last;
};

// Kept for the F1 smoke test: a plain function the manifest no longer references.
export const handler = async (): Promise<string> => "Countersign for Jira";
