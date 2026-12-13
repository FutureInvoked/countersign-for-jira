import { describe, expect, it } from "vitest";
import {
  approvalProgress,
  channelLabel,
  decisionState,
  diffRows,
  evidenceNote,
  expiryText,
  ledgerVerdict,
  opSummary,
  parsePolicyForm,
  policyRows,
  CAP_LABEL,
  shortHash,
  statusLozenge,
  type QueueRow,
} from "../../src/frontend/view-model";
import { DEFAULT_POLICY } from "../../src/core/policy";
import { sampleProposal } from "../adapters/repo.contract";

const row = (over: Partial<QueueRow> = {}): QueueRow => ({
  ...sampleProposal("CS-7"),
  approvals: [],
  approvalCount: 0,
  approvalsNeeded: 1,
  canDecide: true,
  isRequester: false,
  ...over,
});

describe("statusLozenge", () => {
  it("maps every status to a UI Kit Lozenge appearance and plain words", () => {
    const all = ["pending", "approved", "queued", "executing", "executed", "rejected", "expired", "blocked", "failed", "stale"] as const;
    const allowed = ["default", "inprogress", "moved", "new", "removed", "success"];
    for (const s of all) {
      const l = statusLozenge(s);
      expect(allowed).toContain(l.appearance);
      expect(l.text.length).toBeGreaterThan(2);
    }
    expect(statusLozenge("pending")).toEqual({ appearance: "inprogress", text: "Waiting for approval" });
    expect(statusLozenge("executed")).toEqual({ appearance: "success", text: "Done" });
    expect(statusLozenge("blocked")).toEqual({ appearance: "removed", text: "Blocked by policy" });
  });
});

describe("opSummary and diff", () => {
  it("describes each operation in one plain line", () => {
    expect(opSummary(sampleProposal("CS-1"))).toBe("Move SHIP-3, SHIP-9 to Done");
    expect(opSummary(sampleProposal("CS-2", { draft: { opType: "edit_field", projectKey: "SHIP", issueKeys: ["SHIP-14"], field: "fixVersions", value: "2.5" } }))).toBe("Set fixVersions to 2.5 on SHIP-14");
    expect(opSummary(sampleProposal("CS-3", { draft: { opType: "comment", projectKey: "SHIP", issueKeys: ["SHIP-14"], commentBody: "x" } }))).toBe("Comment on SHIP-14");
    expect(opSummary(sampleProposal("CS-4", { draft: { opType: "release_version", projectKey: "SHIP", issueKeys: [], versionName: "2.4" } }))).toBe("Release SHIP 2.4");
    const many = sampleProposal("CS-5", { draft: { opType: "transition", projectKey: "SHIP", issueKeys: Array.from({ length: 8 }, (_, i) => `SHIP-${i + 1}`), targetStatus: "Done" } });
    expect(opSummary(many)).toBe("Move SHIP-1, SHIP-2, SHIP-3, SHIP-4 and 4 more to Done");
  });

  it("formats before/after values for the diff table", () => {
    const p = sampleProposal("CS-1", {
      diff: [
        { issueKey: "SHIP-14", field: "fixVersions", before: ["2.4"], after: ["2.5"] },
        { issueKey: "SHIP-21", field: "assignee", before: null, after: "acc-sam" },
        { issueKey: "SHIP 2.4", field: "released", before: false, after: true },
      ],
    });
    expect(diffRows(p)).toEqual([
      { issueKey: "SHIP-14", field: "fixVersions", before: "2.4", after: "2.5" },
      { issueKey: "SHIP-21", field: "assignee", before: "unassigned", after: "acc-sam" },
      { issueKey: "SHIP 2.4", field: "released", before: "no", after: "yes" },
    ]);
  });
});

describe("decisionState: the Approve button never lies", () => {
  it("disabled for the requester, with the reason", () => {
    expect(decisionState(row({ isRequester: true, canDecide: false }))).toEqual({ canApprove: false, canReject: false, reason: "You asked for this change, so someone else must approve it." });
  });
  it("disabled when not pending or already decided", () => {
    expect(decisionState(row({ status: "executed", canDecide: false })).reason).toBe("This proposal is done.");
    expect(decisionState(row({ canDecide: false, approvals: [{ proposalId: "CS-7", approverAccountId: "me", decision: "approve", payloadHash: "h", at: "t" }] }), "me").reason).toBe("You already approved this.");
  });
  it("enabled otherwise", () => {
    expect(decisionState(row())).toEqual({ canApprove: true, canReject: true, reason: null });
  });
  it("progress text", () => {
    expect(approvalProgress(row({ approvalCount: 1, approvalsNeeded: 2 }))).toBe("1 of 2 approvals");
    expect(approvalProgress(row({ approvalsNeeded: 0 }))).toBe("No approval needed");
    expect(approvalProgress(row({ approvalsNeeded: null }))).toBe("Cannot be approved");
  });
});

describe("small formatters", () => {
  it("channel, hash, expiry", () => {
    expect(channelLabel("rovo")).toBe("Rovo agent");
    expect(channelLabel("mcp")).toBe("MCP client");
    expect(shortHash("a".repeat(64))).toBe("aaaaaaaaaaaa…");
    const p = sampleProposal("CS-1");
    expect(expiryText(p, new Date("2026-12-01T13:00:00Z"))).toBe("expires in 23 h");
    expect(expiryText(p, new Date("2026-12-02T11:30:00Z"))).toBe("expires in 30 min");
    expect(expiryText(p, new Date("2026-12-03T00:00:00Z"))).toBe("expired");
  });

  it("ledger verdict", () => {
    expect(ledgerVerdict({ ok: true, count: 14, headHash: "b".repeat(64) })).toEqual({ appearance: "success", title: "Ledger intact", body: "14 entries. Head bbbbbbbbbbbb…" });
    expect(ledgerVerdict({ ok: true, count: 14, headHash: "b".repeat(64), unanchored: 1 }).body).toBe("14 entries. Head bbbbbbbbbbbb…; the newest entry is not anchored yet (the next entry anchors it)");
    expect(ledgerVerdict({ ok: true, count: 14, headHash: "b".repeat(64), unanchored: 2 }).body).toMatch(/newest 2 entries are not anchored yet \(the next entry anchors them\)$/);
    expect(ledgerVerdict({ ok: false, count: 4, headHash: null, firstBadSeq: 5, error: "seq 5: hash does not match its content" })).toEqual({ appearance: "error", title: "Ledger broken at entry 5", body: "seq 5: hash does not match its content" });
  });
});

describe("policy view and form", () => {
  it("policyRows lists tiers and limits in words", () => {
    const rows = policyRows(DEFAULT_POLICY);
    expect(rows).toContainEqual({ label: "Release a version", value: "2 approvers" });
    expect(rows).toContainEqual({ label: "Comment", value: "Runs without approval (logged)" });
    expect(rows).toContainEqual({ label: "Issues per proposal", value: "25" });
    expect(rows).toContainEqual({ label: "Projects", value: "All projects" });
    // F-06: the cap counts per requester and channel, not per agent (an agent id is caller-supplied).
    expect(rows).toContainEqual({ label: CAP_LABEL, value: "20" });
    expect(rows.some((r) => /per agent/i.test(r.label))).toBe(false);
    expect(parsePolicyForm({ maxExecutedPerAgentPerHour: "0" }).errors[0]).toContain(CAP_LABEL);
  });

  it("parsePolicyForm turns form fields into policy changes, with errors for bad input", () => {
    const ok = parsePolicyForm({
      tier_comment: "one", tier_transition: "one", tier_edit_field: "two", tier_release_version: "two",
      maxIssuesPerProposal: "10", projectsInScope: "SHIP, OPS", ttlHours: "12",
      freezeWindows: "Year-end freeze | 2026-12-18T18:00:00+01:00 | 2027-01-04T08:00:00+01:00",
    });
    expect(ok.errors).toEqual([]);
    expect(ok.changes).toMatchObject({
      tiers: { comment: "one", edit_field: "two" }, maxIssuesPerProposal: 10, projectsInScope: ["SHIP", "OPS"], ttlHours: 12,
      freezeWindows: [{ label: "Year-end freeze", start: "2026-12-18T18:00:00+01:00", end: "2027-01-04T08:00:00+01:00" }],
    });
    expect(parsePolicyForm({ projectsInScope: "*" }).changes.projectsInScope).toBe("*");
    const bad = parsePolicyForm({ maxIssuesPerProposal: "lots", freezeWindows: "only a label", projectsInScope: "ship" });
    expect(bad.errors.length).toBe(3);
  });
});

describe("evidenceNote (copy bug found on the site)", () => {
  it("no evidence → one plain note, no contradictory warning", () => {
    expect(evidenceNote(row({ evidenceIds: [], uncited: true }))).toEqual({ text: "No evidence cited.", warn: null });
  });
  it("cited and current → lists them, no warning", () => {
    expect(evidenceNote(row({ evidenceIds: ["ev-SHIP-3-1"], uncited: false }))).toEqual({ text: "Evidence: ev-SHIP-3-1", warn: null });
  });
  it("cited but stale or unknown → lists them and warns", () => {
    expect(evidenceNote(row({ evidenceIds: ["ev-SHIP-3-1"], uncited: true })).warn).toMatch(/doesn't match the issues as they are now/);
  });
});

describe("Q1: error words and attempt()", () => {
  it("errorText turns failures into short plain sentences, never a stack", async () => {
    const { errorText } = await import("../../src/frontend/view-model");
    expect(errorText(new Error("Invocation timed out after 25s"))).toBe("Jira took too long to answer. Try again.");
    expect(errorText(new Error("Request failed with status 403"))).toBe("You don't have permission to do that.");
    expect(errorText(new Error("The issue no longer exists"))).toBe("The issue no longer exists");
    expect(errorText("plain words")).toBe("plain words");
    expect(errorText(undefined)).toBe("Something went wrong. Try again.");
    expect(errorText({ weird: true })).toBe("Something went wrong. Try again.");
    const long = errorText(new Error("x".repeat(500)));
    expect(long.length).toBeLessThanOrEqual(200);
    expect(errorText(new Error("boom\n    at foo (src/x.ts:1:1)"))).toBe("boom");
  });

  it("attempt() never throws: ok with the value, or not ok with errorText", async () => {
    const { attempt } = await import("../../src/frontend/view-model");
    expect(await attempt(async () => 7)).toEqual({ ok: true, value: 7 });
    expect(await attempt(async () => { throw new Error("Request failed with status 403"); })).toEqual({ ok: false, message: "You don't have permission to do that." });
    expect(await attempt(() => { throw new Error("sync"); })).toEqual({ ok: false, message: "sync" });
  });

  it("panelEmptyText explains a missing issue context and an empty issue", async () => {
    const { panelEmptyText } = await import("../../src/frontend/view-model");
    expect(panelEmptyText(undefined)).toBe("Open an issue to see the agent proposals for it.");
    expect(panelEmptyText("SHIP-3")).toBe("No agent proposals for SHIP-3.");
  });
});

describe("Q1 narrow widths: compact queue rows", () => {
  it("four cells: ID, change, status, and approvals only while a decision is open", async () => {
    const { queueRowView, QUEUE_COLUMNS } = await import("../../src/frontend/view-model");
    expect(QUEUE_COLUMNS.map((c) => c.key)).toEqual(["id", "what", "status", "open"]);
    const pending = queueRowView(row({ approvalCount: 0, approvalsNeeded: 1 }));
    expect(pending).toEqual({ id: "CS-7", change: "Move SHIP-3, SHIP-9 to Done", status: { appearance: "inprogress", text: "Waiting for approval" }, note: "0 of 1 approval · Rovo agent" });
    expect(queueRowView(row({ status: "executed", approvalsNeeded: 0 })).note).toBe("Rovo agent");
    expect(queueRowView(row({ status: "blocked", approvalsNeeded: null, channel: "mcp" })).note).toBe("MCP client");
  });
});

describe("Q4: approval count grammar", () => {
  it("singular when one approval is needed", () => {
    expect(approvalProgress(row({ approvalCount: 0, approvalsNeeded: 1 }))).toBe("0 of 1 approval");
    expect(approvalProgress(row({ approvalCount: 1, approvalsNeeded: 2 }))).toBe("1 of 2 approvals");
  });
});

describe("A-49 readBackView and the queue note", () => {
  const at = "2026-12-01T12:00:00.000Z";
  it("hidden until something was written", async () => {
    const { readBackView } = await import("../../src/frontend/view-model");
    expect(readBackView(row())).toBeNull();
    expect(readBackView(row({ readBack: { verification: "none", receipts: [] } }))).toBeNull();
  });

  it("verified: success lozenge, approved vs Jira-now per target, no warning", async () => {
    const { readBackView } = await import("../../src/frontend/view-model");
    const v = readBackView(row({ status: "executed", readBack: { verification: "verified", receipts: [
      { index: 0, target: "SHIP-3", verdict: "verified", field: "status", expected: "Done", actual: "Done", at },
      { index: 1, target: "SHIP-14", verdict: "verified", field: "assignee", expected: null, actual: null, at },
    ] } }))!;
    expect(v.lozenge).toEqual({ appearance: "success", text: "Read back: all in Jira" });
    expect(v.warn).toBeNull();
    expect(v.rows[0]).toMatchObject({ target: "SHIP-3", field: "status", expected: "Done", actual: "Done", verdict: { text: "In Jira" } });
    expect(v.rows[1]).toMatchObject({ expected: "unassigned", actual: "unassigned" });
  });

  it("false_success: error lozenge, warning, and the queue row says it didn't stick", async () => {
    const { readBackView, queueRowView } = await import("../../src/frontend/view-model");
    const r = row({ status: "executed", readBack: { verification: "false_success", receipts: [
      { index: 0, target: "SHIP-3", verdict: "false_success", field: "status", expected: "Done", actual: "Reopened", detail: "Jira accepted the write, but SHIP-3 status is Reopened, expected Done", at },
    ] } });
    const v = readBackView(r)!;
    expect(v.lozenge.appearance).toBe("removed");
    expect(v.warn).toMatch(/NOT what Jira holds/);
    expect(v.rows[0]).toMatchObject({ expected: "Done", actual: "Reopened", verdict: { text: "Didn't stick" } });
    expect(queueRowView(r).note).toMatch(/didn't stick in Jira/);
    expect(queueRowView(row({ status: "executed" })).note).not.toMatch(/stick/);
  });

  it("unverifiable rows show why instead of a value", async () => {
    const { readBackView } = await import("../../src/frontend/view-model");
    const v = readBackView(row({ readBack: { verification: "unverifiable", receipts: [
      { index: 0, target: "SHIP-14", verdict: "unverifiable", field: "comment", expected: "x", detail: "Jira didn't return a comment id", at },
    ] } }))!;
    expect(v.lozenge.text).toBe("Read back: not all confirmed");
    expect(v.rows[0]).toMatchObject({ actual: "", detail: "Jira didn't return a comment id", verdict: { text: "Not confirmed" } });
  });
});

describe("consent message", () => {
  it("tells the user to allow access instead of claiming they lack permission", async () => {
    const { errorText } = await import("../../src/frontend/view-model");
    expect(errorText(Object.assign(new Error("Authentication Required"), { name: "NEEDS_AUTHENTICATION_ERR" })))
      .toBe("Countersign needs your OK to check your Jira permissions as you. Choose Allow access when Jira asks, then try again.");
  });
});
