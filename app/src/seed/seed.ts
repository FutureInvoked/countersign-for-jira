/**
 * Demo seeding for the owner's dev site (P1). Creates project SHIP (if missing), versions 2.4 and 2.5,
 * and the 40 fixture issues, then moves each to its demo status.
 *   - idempotent: each issue carries the label cs-demo-<n>; existing ones are skipped;
 *   - adaptive: if the site's workflow lacks a status, the nearest one in a fallback chain is used,
 *     and every fallback is reported;
 *   - dry run by default (apply=false): reads only, returns the plan.
 * Runs locally (scripts/seed-demo.ts) with the owner's API token; never part of the Forge app.
 */
import { SHIP_VERSIONS, shipIssues } from "../fixtures/ship";

export interface SeedClient {
  myself(): Promise<{ accountId: string }>;
  getProject(key: string): Promise<{ id: string; key: string } | null>;
  createProject(key: string, name: string, leadAccountId: string): Promise<{ id: string; key: string }>;
  listVersions(projectKey: string): Promise<Array<{ id: string; name: string }>>;
  createVersion(projectId: string, name: string, releaseDate?: string): Promise<{ id: string; name: string }>;
  findIssueByLabel(projectKey: string, label: string): Promise<{ key: string; status: string } | null>;
  createIssue(f: { projectKey: string; summary: string; issueType: string; priority: string; labels: string[]; fixVersion: string; assigneeAccountId: string | null }): Promise<{ key: string }>;
  /** Move to the first status in `chain` that the workflow offers; returns it, or null. */
  transitionTo(key: string, chain: string[]): Promise<string | null>;
  setFlagged(key: string): Promise<boolean>;
}

export const STATUS_CHAINS: Record<string, string[]> = {
  "To Do": [],
  "In Progress": ["In Progress"],
  "In Review": ["In Review", "In Progress"],
  Resolved: ["Resolved", "In Review", "In Progress"],
  Done: ["Done"],
  Closed: ["Closed", "Done"],
};

export interface SeedReport {
  project: string;
  created: number;
  skipped: number;
  fallbacks: Array<{ key: string; wanted: string; got: string | null }>;
  keyMap: Record<string, string>;
  planned: string[];
  warnings: string[];
}

export async function runSeed(c: SeedClient, opts: { apply: boolean; projectKey?: string }): Promise<SeedReport> {
  const projectKey = opts.projectKey ?? "SHIP";
  const report: SeedReport = { project: projectKey, created: 0, skipped: 0, fallbacks: [], keyMap: {}, planned: [], warnings: [] };
  const me = await c.myself();

  let project = await c.getProject(projectKey);
  if (!project) {
    report.planned.push(`create project ${projectKey}`);
    if (opts.apply) project = await c.createProject(projectKey, "Ship (Countersign demo)", me.accountId);
  }

  const existingVersions = project ? await c.listVersions(projectKey) : [];
  for (const v of SHIP_VERSIONS) {
    if (existingVersions.some((x) => x.name === v.name)) continue;
    report.planned.push(`create version ${v.name}`);
    if (opts.apply && project) await c.createVersion(project.id, v.name, v.releaseDate);
  }

  for (const fx of shipIssues()) {
    const n = fx.key.split("-")[1];
    const label = `cs-demo-${n}`;
    const found = project ? await c.findIssueByLabel(projectKey, label) : null;
    if (found) {
      report.skipped++;
      report.keyMap[fx.key] = found.key;
      continue;
    }
    report.planned.push(`create ${fx.key} "${fx.summary}" → ${fx.status.name}${fx.flagged ? " (flagged)" : ""}`);
    if (!opts.apply || !project) continue;

    const created = await c.createIssue({
      projectKey,
      summary: fx.summary,
      issueType: fx.issueType,
      priority: fx.priority,
      labels: ["countersign-demo", label],
      fixVersion: fx.fixVersions[0]!,
      assigneeAccountId: fx.assigneeAccountId ? me.accountId : null,
    });
    report.created++;
    report.keyMap[fx.key] = created.key;
    if (created.key !== fx.key) report.warnings.push(`${fx.key} was created as ${created.key}; the demo script's issue keys will differ`);

    const chain = STATUS_CHAINS[fx.status.name] ?? [fx.status.name];
    if (chain.length) {
      const got = await c.transitionTo(created.key, chain);
      if (got !== fx.status.name) report.fallbacks.push({ key: fx.key, wanted: fx.status.name, got });
    }
    if (fx.flagged && !(await c.setFlagged(created.key))) report.warnings.push(`${created.key}: no Flagged field on this site; flag it by hand`);
  }
  return report;
}
