import { describe, expect, it } from "vitest";
import {
  DEFAULT_POLICY,
  evaluateStatic,
  mergePolicy,
  PolicyConfigError,
  type PolicyDraft,
} from "../../src/core/policy";

const NOW = new Date("2026-12-01T12:00:00Z");
const transition = (n: number, extra: Partial<PolicyDraft> = {}): PolicyDraft => ({
  opType: "transition",
  projectKey: "SHIP",
  issueKeys: Array.from({ length: n }, (_, i) => `SHIP-${i + 1}`),
  targetStatus: "Done",
  ...extra,
});

describe("A-03 tiers", () => {
  it.each([
    ["comment", { opType: "comment", projectKey: "SHIP", issueKeys: ["SHIP-1"], commentBody: "hi" }, "auto"],
    ["transition", transition(2), "one"],
    ["edit_field", { opType: "edit_field", projectKey: "SHIP", issueKeys: ["SHIP-1"], field: "priority", value: "High" }, "one"],
    ["release_version", { opType: "release_version", projectKey: "SHIP", issueKeys: [], versionName: "2.4" }, "two"],
  ] as const)("default tier for %s", (_name, draft, tier) => {
    const d = evaluateStatic(draft as PolicyDraft, DEFAULT_POLICY, NOW);
    expect(d.violations).toEqual([]);
    expect(d.tier).toBe(tier);
    expect(d.allowed).toBe(true);
  });

  it("applies admin overrides (comment raised to one approver, edit to two)", () => {
    const p = mergePolicy({ tiers: { comment: "one", edit_field: "two" } });
    expect(evaluateStatic({ opType: "comment", projectKey: "SHIP", issueKeys: ["SHIP-1"], commentBody: "x" }, p, NOW).tier).toBe("one");
    expect(evaluateStatic({ opType: "edit_field", projectKey: "SHIP", issueKeys: ["SHIP-1"], field: "labels", value: "x" }, p, NOW).tier).toBe("two");
    expect(evaluateStatic(transition(1), p, NOW).tier).toBe("one"); // untouched default kept
  });

  it("a tier set to blocked by the admin blocks with code tier_blocked", () => {
    const p = mergePolicy({ tiers: { release_version: "blocked" } });
    const d = evaluateStatic({ opType: "release_version", projectKey: "SHIP", issueKeys: [], versionName: "2.4" }, p, NOW);
    expect(d.tier).toBe("blocked");
    expect(d.allowed).toBe(false);
    expect(d.codes).toContain("tier_blocked");
  });

  it("unknown op types are blocked", () => {
    const d = evaluateStatic({ ...transition(1), opType: "delete_issue" as never }, DEFAULT_POLICY, NOW);
    expect(d.tier).toBe("blocked");
    expect(d.codes).toContain("unknown_op");
  });

  it("refuses overrides that name unknown ops or unknown tiers, or a downgrade of release below one approver", () => {
    expect(() => mergePolicy({ tiers: { nuke: "auto" } as never })).toThrow(PolicyConfigError);
    expect(() => mergePolicy({ tiers: { comment: "sometimes" } as never })).toThrow(PolicyConfigError);
    expect(() => mergePolicy({ tiers: { release_version: "auto" } })).toThrow(PolicyConfigError);
    expect(() => mergePolicy({ maxIssuesPerProposal: 0 })).toThrow(PolicyConfigError);
    expect(() => mergePolicy({ maxIssuesPerProposal: 501 })).toThrow(PolicyConfigError);
  });
});

describe("A-04 caps, scope, fields, statuses", () => {
  it("25 issues is allowed, 26 is blocked with cap_issues", () => {
    expect(evaluateStatic(transition(25), DEFAULT_POLICY, NOW).allowed).toBe(true);
    const d = evaluateStatic(transition(26), DEFAULT_POLICY, NOW);
    expect(d.allowed).toBe(false);
    expect(d.tier).toBe("blocked");
    expect(d.codes).toContain("cap_issues");
  });

  it("a proposal with no target issues (where one is needed) is blocked", () => {
    expect(evaluateStatic(transition(0), DEFAULT_POLICY, NOW).codes).toContain("no_targets");
  });

  it("duplicate issue keys count once (no cap bypass, no double write)", () => {
    const d = evaluateStatic({ ...transition(1), issueKeys: ["SHIP-1", "SHIP-1"] }, DEFAULT_POLICY, NOW);
    expect(d.codes).toContain("duplicate_target");
  });

  it("projects outside scope give scope; issues from another project than the proposal give scope", () => {
    const p = mergePolicy({ projectsInScope: ["SHIP"] });
    expect(evaluateStatic({ ...transition(1), projectKey: "OPS", issueKeys: ["OPS-1"] }, p, NOW).codes).toContain("scope");
    expect(evaluateStatic({ ...transition(1), issueKeys: ["SHIP-1", "OPS-2"] }, p, NOW).codes).toContain("scope");
    expect(evaluateStatic(transition(1), p, NOW).allowed).toBe(true);
  });

  it("'*' scope allows any project but still requires issues to belong to the proposal's project", () => {
    const d = evaluateStatic({ ...transition(1), issueKeys: ["SHIP-1", "OPS-2"] }, DEFAULT_POLICY, NOW);
    expect(d.codes).toContain("scope");
  });

  it("malformed issue keys are blocked with invalid_issue_key", () => {
    for (const bad of ["ship-1", "SHIP-", "SHIP-1/../2", "SHIP-01x", "", "1-SHIP"]) {
      expect(evaluateStatic({ ...transition(1), issueKeys: [bad] }, DEFAULT_POLICY, NOW).codes, bad).toContain("invalid_issue_key");
    }
  });

  it("protected fields can never be edited, even if an admin lists them as editable", () => {
    const p = mergePolicy({ editableFields: ["assignee", "reporter"] });
    for (const field of ["reporter", "security"]) {
      const d = evaluateStatic({ opType: "edit_field", projectKey: "SHIP", issueKeys: ["SHIP-1"], field, value: "x" }, p, NOW);
      expect(d.codes, field).toContain("protected_field");
    }
  });

  it("fields not on the editable list give field_not_allowed", () => {
    const d = evaluateStatic({ opType: "edit_field", projectKey: "SHIP", issueKeys: ["SHIP-1"], field: "summary", value: "x" }, DEFAULT_POLICY, NOW);
    expect(d.codes).toContain("field_not_allowed");
  });

  it("target statuses off the allowlist give status_not_allowed (case-insensitive match)", () => {
    expect(evaluateStatic(transition(1, { targetStatus: "Won't Do" }), DEFAULT_POLICY, NOW).codes).toContain("status_not_allowed");
    expect(evaluateStatic(transition(1, { targetStatus: "done" }), DEFAULT_POLICY, NOW).allowed).toBe(true);
    expect(evaluateStatic(transition(1, { targetStatus: undefined }), DEFAULT_POLICY, NOW).codes).toContain("status_not_allowed");
  });

  it("release_version needs a version name and a project, and takes no issue keys", () => {
    expect(evaluateStatic({ opType: "release_version", projectKey: "SHIP", issueKeys: [] }, DEFAULT_POLICY, NOW).codes).toContain("missing_version");
    expect(evaluateStatic({ opType: "release_version", projectKey: "SHIP", issueKeys: ["SHIP-1"], versionName: "2.4" }, DEFAULT_POLICY, NOW).codes).toContain("unexpected_targets");
  });

  it("comment targets exactly one issue and needs a non-empty body of at most 5000 chars", () => {
    const c = (issueKeys: string[], commentBody?: string): PolicyDraft => ({ opType: "comment", projectKey: "SHIP", issueKeys, commentBody });
    expect(evaluateStatic(c(["SHIP-1", "SHIP-2"], "x"), DEFAULT_POLICY, NOW).codes).toContain("cap_issues");
    expect(evaluateStatic(c(["SHIP-1"], "  "), DEFAULT_POLICY, NOW).codes).toContain("empty_comment");
    expect(evaluateStatic(c(["SHIP-1"], "x".repeat(5001)), DEFAULT_POLICY, NOW).codes).toContain("comment_too_long");
  });

  it("reports every violation, not just the first", () => {
    const p = mergePolicy({ projectsInScope: ["SHIP"] });
    const d = evaluateStatic({ ...transition(26), projectKey: "OPS", issueKeys: Array.from({ length: 26 }, (_, i) => `OPS-${i + 1}`), targetStatus: "Nope" }, p, NOW);
    expect(d.codes).toEqual(expect.arrayContaining(["cap_issues", "scope", "status_not_allowed"]));
  });
});

describe("A-05 freeze window", () => {
  // Window: Fri 18 Dec 2026 18:00 Prague (UTC+1) → Mon 4 Jan 2027 08:00 Prague; [start, end)
  const p = mergePolicy({
    freezeWindows: [{ label: "Year-end freeze", start: "2026-12-18T18:00:00+01:00", end: "2027-01-04T08:00:00+01:00" }],
  });
  const release: PolicyDraft = { opType: "release_version", projectKey: "SHIP", issueKeys: [], versionName: "2.4" };

  it.each([
    ["one ms before start (UTC)", "2026-12-18T16:59:59.999Z", false],
    ["exactly at start (UTC)", "2026-12-18T17:00:00.000Z", true],
    ["at start written in Prague time", "2026-12-18T18:00:00+01:00", true],
    ["inside", "2026-12-25T10:00:00+01:00", true],
    ["one ms before end (Prague)", "2027-01-04T07:59:59.999+01:00", true],
    ["exactly at end (UTC)", "2027-01-04T07:00:00.000Z", false],
  ])("release %s → frozen=%s", (_l, at, frozen) => {
    const d = evaluateStatic(release, p, new Date(at));
    expect(d.codes.includes("freeze")).toBe(frozen);
  });

  it("blocks transitions to a done-category status inside the window, but not other transitions", () => {
    const inside = new Date("2026-12-20T12:00:00Z");
    expect(evaluateStatic(transition(1, { targetStatus: "Done" }), p, inside).codes).toContain("freeze");
    expect(evaluateStatic(transition(1, { targetStatus: "In Progress" }), p, inside).allowed).toBe(true);
    expect(evaluateStatic({ opType: "comment", projectKey: "SHIP", issueKeys: ["SHIP-1"], commentBody: "x" }, p, inside).allowed).toBe(true);
  });

  it("the violation message names the window", () => {
    const d = evaluateStatic(release, p, new Date("2026-12-20T12:00:00Z"));
    expect(d.violations.find((v) => v.code === "freeze")?.message).toContain("Year-end freeze");
  });

  it("refuses freeze windows that end before they start or have unparseable dates or no offset", () => {
    expect(() => mergePolicy({ freezeWindows: [{ label: "x", start: "2026-12-20T00:00:00Z", end: "2026-12-19T00:00:00Z" }] })).toThrow(PolicyConfigError);
    expect(() => mergePolicy({ freezeWindows: [{ label: "x", start: "soon", end: "2026-12-19T00:00:00Z" }] })).toThrow(PolicyConfigError);
    expect(() => mergePolicy({ freezeWindows: [{ label: "x", start: "2026-12-18T18:00:00", end: "2026-12-19T00:00:00Z" }] })).toThrow(PolicyConfigError);
  });
});
