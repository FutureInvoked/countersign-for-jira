/**
 * Demo data for project SHIP (used by FakeJira, the tests and later tools/seed-demo.ts).
 * Fictional people and work. Version 2.4 is the release in the demo story (SPEC §2):
 *   16 done, 2 resolved but not closed (SHIP-3, SHIP-9), 1 open blocker (SHIP-14), 1 flagged (SHIP-17).
 * Version 2.5 holds SHIP-21..SHIP-40 (20 to-do issues) so the "reassign 30 issues" step has targets
 * across both versions.
 */
import type { JiraIssue, JiraTransition, JiraVersion, Permission, StatusCategory } from "../adapters/ports";

export const SHIP_USERS = {
  mira: { accountId: "acc-mira", displayName: "Mira (engineer)" },
  alex: { accountId: "acc-alex", displayName: "Alex (release manager)" },
  sam: { accountId: "acc-sam", displayName: "Sam (eng lead)" },
  viewer: { accountId: "acc-viewer", displayName: "Vic (viewer)" },
} as const;

const ALL: Permission[] = ["BROWSE_PROJECTS", "EDIT_ISSUES", "TRANSITION_ISSUES", "ADD_COMMENTS", "ASSIGN_ISSUES", "ADMINISTER_PROJECTS"];
export const SHIP_PERMISSIONS: Record<string, Permission[]> = {
  [SHIP_USERS.mira.accountId]: ["BROWSE_PROJECTS", "EDIT_ISSUES", "TRANSITION_ISSUES", "ADD_COMMENTS", "ASSIGN_ISSUES"],
  [SHIP_USERS.alex.accountId]: [...ALL, "ADMINISTER"],
  [SHIP_USERS.sam.accountId]: ALL,
  [SHIP_USERS.viewer.accountId]: ["BROWSE_PROJECTS"],
};

export const SHIP_STATUSES: Record<string, StatusCategory> = {
  "To Do": "new",
  "In Progress": "indeterminate",
  "In Review": "indeterminate",
  Resolved: "indeterminate",
  Done: "done",
  Closed: "done",
};

/** Every status can move to every other status in the demo workflow; ids are stable. */
export const SHIP_TRANSITIONS: JiraTransition[] = [
  { id: "11", name: "To Do", toStatus: "To Do" },
  { id: "21", name: "Start", toStatus: "In Progress" },
  { id: "25", name: "Review", toStatus: "In Review" },
  { id: "28", name: "Resolve", toStatus: "Resolved" },
  { id: "31", name: "Done", toStatus: "Done" },
  { id: "41", name: "Close", toStatus: "Closed" },
];

export const SHIP_VERSIONS: JiraVersion[] = [
  { id: "10024", name: "2.4", projectKey: "SHIP", released: false, releaseDate: "2026-12-03" },
  { id: "10025", name: "2.5", projectKey: "SHIP", released: false, releaseDate: "2027-01-14" },
];

const BASE_TIME = Date.parse("2026-11-30T09:00:00Z");
const summaries = [
  "Checkout retries on timeout", "Resolve stale cart badge", "Export CSV with BOM", "Dark mode for settings",
  "Rate-limit login attempts", "Cache product images", "Fix flaky payment test", "Audit log page size",
  "Retry webhook delivery", "Remove legacy coupon code", "Accessible date picker", "Upgrade build image",
  "Paginate order history", "Payment provider outage banner", "Translate checkout errors", "Faster search index",
  "Flag suspicious refunds", "Reduce bundle size", "Health check endpoint", "Update privacy copy",
];

function issue(n: number, over: Partial<JiraIssue>): JiraIssue {
  const status = over.status?.name ?? "Done";
  return {
    key: `SHIP-${n}`,
    id: String(20000 + n),
    projectKey: "SHIP",
    summary: summaries[(n - 1) % summaries.length]!,
    issueType: "Story",
    status: { name: status, category: SHIP_STATUSES[status] ?? "indeterminate" },
    resolution: SHIP_STATUSES[status] === "done" ? "Done" : null,
    priority: "Medium",
    assigneeAccountId: SHIP_USERS.mira.accountId,
    labels: [],
    fixVersions: ["2.4"],
    flagged: false,
    blockedBy: [],
    updated: new Date(BASE_TIME + n * 60_000).toISOString().replace("Z", "+0000"),
    ...over,
  };
}

const st = (name: string) => ({ name, category: SHIP_STATUSES[name]! });

export function shipIssues(): JiraIssue[] {
  const out: JiraIssue[] = [];
  for (let n = 1; n <= 20; n++) {
    if (n === 3 || n === 9) out.push(issue(n, { status: st("Resolved"), resolution: "Fixed" }));
    else if (n === 14) out.push(issue(n, { status: st("In Progress"), issueType: "Bug", priority: "Highest", summary: "Payment provider outage banner" }));
    else if (n === 17) out.push(issue(n, { status: st("In Review"), flagged: true }));
    else out.push(issue(n, { status: st(n % 5 === 0 ? "Closed" : "Done") }));
  }
  for (let n = 21; n <= 40; n++) {
    out.push(issue(n, { status: st("To Do"), fixVersions: ["2.5"], assigneeAccountId: null, summary: `Backlog item ${n}` }));
  }
  return out;
}
