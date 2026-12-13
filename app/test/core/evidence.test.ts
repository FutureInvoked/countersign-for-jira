import { describe, expect, it } from "vitest";
import type { JiraIssue } from "../../src/adapters/ports";
import { classify, evidenceId, readiness } from "../../src/core/evidence";
import { shipIssues } from "../../src/fixtures/ship";

const v24 = () => shipIssues().filter((i) => i.fixVersions.includes("2.4"));

describe("A-23 release readiness evidence", () => {
  it("classifies the SHIP 2.4 fixture: 16 done, 2 resolved-not-closed, 1 blocker, 1 flagged, 0 open", () => {
    const r = readiness(v24(), "2.4");
    expect(r.counts).toEqual({ total: 20, done: 16, resolved_not_closed: 2, blocker: 1, flagged: 1, open: 0 });
    expect(r.items.filter((i) => i.class === "resolved_not_closed").map((i) => i.issueKey)).toEqual(["SHIP-3", "SHIP-9"]);
    expect(r.items.filter((i) => i.class === "blocker").map((i) => i.issueKey)).toEqual(["SHIP-14"]);
    expect(r.items.filter((i) => i.class === "flagged").map((i) => i.issueKey)).toEqual(["SHIP-17"]);
    expect(r.ready).toBe(false);
  });

  it("gives every issue an evidence id, and each id is unique", () => {
    const r = readiness(v24(), "2.4");
    expect(r.items.every((i) => /^ev-SHIP-\d+-[0-9a-f]{8}$/.test(i.id))).toBe(true);
    expect(new Set(r.evidenceIds).size).toBe(20);
  });

  it("evidence ids are deterministic and change when the issue changes (stale evidence stops matching)", () => {
    const i = v24()[2]!;
    expect(evidenceId(i)).toBe(evidenceId(structuredClone(i)));
    expect(evidenceId({ ...i, updated: "2026-12-01T10:00:00.000+0000" })).not.toBe(evidenceId(i));
    expect(evidenceId({ ...i, status: { name: "Done", category: "done" } })).not.toBe(evidenceId(i));
  });

  it("class precedence: done > blocker > flagged > resolved_not_closed > open", () => {
    const base = v24()[0]!;
    const mk = (over: Partial<JiraIssue>): JiraIssue => ({ ...base, ...over });
    const open = { name: "In Progress", category: "indeterminate" as const };
    expect(classify(mk({ status: { name: "Done", category: "done" }, flagged: true, priority: "Highest" }))).toBe("done");
    expect(classify(mk({ status: open, flagged: true, priority: "Highest" }))).toBe("blocker");
    expect(classify(mk({ status: open, blockedBy: ["SHIP-99"] }))).toBe("blocker");
    expect(classify(mk({ status: { name: "Resolved", category: "indeterminate" }, flagged: true, priority: "Medium" }))).toBe("flagged");
    expect(classify(mk({ status: { name: "Resolved", category: "indeterminate" }, priority: "Medium", resolution: "Fixed" }))).toBe("resolved_not_closed");
    expect(classify(mk({ status: open, resolution: "Fixed", priority: "Low" }))).toBe("resolved_not_closed");
    expect(classify(mk({ status: open, resolution: null, priority: "Low" }))).toBe("open");
  });

  it("suggests the next step per class (the agent proposes; nothing here acts)", () => {
    const r = readiness(v24(), "2.4");
    expect(r.items.find((i) => i.issueKey === "SHIP-3")!.suggestion).toMatch(/Done/);
    expect(r.items.find((i) => i.issueKey === "SHIP-14")!.suggestion).toMatch(/next version|resolve/);
    expect(r.items.find((i) => i.issueKey === "SHIP-1")!.suggestion).toBeNull();
  });

  it("summary is one line with the counts and the keys that need attention", () => {
    const r = readiness(v24(), "2.4");
    expect(r.summary).toBe("2.4: 20 issues: 16 done, 2 resolved but not closed (SHIP-3, SHIP-9), 1 open blocker (SHIP-14), 1 flagged (SHIP-17), 0 other open. Not ready.");
  });

  it("an all-done version is ready; an empty version is not", () => {
    const allDone = v24().map((i) => ({ ...i, status: { name: "Done", category: "done" as const }, flagged: false, blockedBy: [], resolution: "Done" }));
    expect(readiness(allDone, "2.4")).toMatchObject({ ready: true });
    expect(readiness([], "9.9")).toMatchObject({ ready: false, counts: { total: 0 } });
    expect(readiness([], "9.9").summary).toMatch(/no issues/);
  });

  it("stays well under the 5 MB action limit for 500 issues", () => {
    const many: JiraIssue[] = Array.from({ length: 500 }, (_, k) => ({ ...v24()[k % 20]!, key: `SHIP-${k + 1}`, id: String(30000 + k), summary: "x".repeat(200) }));
    const json = JSON.stringify(readiness(many, "2.4"));
    expect(json.length).toBeLessThan(1_000_000);
  });

  it("truncates long summaries so a hostile summary can't bloat the agent's context", () => {
    const i = { ...v24()[0]!, summary: "y".repeat(5000) };
    expect(readiness([i], "2.4").items[0]!.summary.length).toBeLessThanOrEqual(201);
  });
});

describe("D2: truncated searches are never reported as complete", () => {
  it("says how many issues were checked and is never 'ready' when the search was cut off", () => {
    const all = shipIssues().filter((i) => i.fixVersions.includes("2.4")).map((i) => ({ ...i, status: { name: "Done", category: "done" as const }, flagged: false, blockedBy: [], resolution: "Done" }));
    const cut = Object.assign([...all], { truncated: true });
    const r = readiness(cut, "2.4");
    expect(r.ready).toBe(false);
    expect(r.truncated).toBe(true);
    expect(r.summary).toMatch(/only the first 20 issues were checked/i);
    expect(readiness(all, "2.4")).toMatchObject({ ready: true, truncated: false });
  });
});
