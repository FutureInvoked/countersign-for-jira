/**
 * Seed the demo project on the owner's dev site.
 *
 *   npm run seed                # dry run: shows what it would create
 *   npm run seed -- --apply     # creates SHIP, versions 2.4/2.5 and 40 issues (idempotent)
 *
 * Reads JIRA_SITE, JIRA_EMAIL, JIRA_API_TOKEN from repo/.env (gitignored; the owner fills it in).
 * Prints counts and issue keys only; never the token.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RestSeedClient } from "../src/seed/rest-client";
import { runSeed } from "../src/seed/seed";

const envPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".env");
if (!existsSync(envPath)) {
  console.error(`No ${envPath}. Ask the owner to create it with JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN.`);
  process.exit(2);
}
const env = Object.fromEntries(
  readFileSync(envPath, "utf8")
    .split("\n")
    .map((l) => /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => [m[1]!, m[2]!.replace(/^["']|["']$/g, "")]),
);

const apply = process.argv.includes("--apply");
try {
  const client = new RestSeedClient({ site: env.JIRA_SITE ?? "", email: env.JIRA_EMAIL ?? "", token: env.JIRA_API_TOKEN ?? "" });
  const r = await runSeed(client, { apply });
  console.log(apply ? "Seed applied." : "Dry run (use --apply to write).");
  console.log(`project ${r.project}: created ${r.created}, already there ${r.skipped}`);
  if (!apply) for (const s of r.planned) console.log(`  would ${s}`);
  for (const f of r.fallbacks) console.log(`  ${f.key}: wanted ${f.wanted}, workflow gave ${f.got ?? "nothing (left as To Do)"}`);
  for (const w of r.warnings) console.log(`  warning: ${w}`);
} catch (e) {
  console.error(`Seed failed: ${(e as Error).message}`);
  process.exit(1);
}
