import { describe, expect, it } from "vitest";
import { FakeJira } from "../../src/adapters/fake-jira";
import { SHIP_USERS } from "../../src/fixtures/ship";

const { mira, alex, viewer } = SHIP_USERS;

describe("SHIP fixtures through FakeJira", () => {
  it("version 2.4 has the demo mix: 16 done, 2 resolved-not-closed, 1 open blocker, 1 flagged", async () => {
    const j = new FakeJira();
    const issues = await j.searchByFixVersion("SHIP", "2.4");
    expect(issues).toHaveLength(20);
    expect(issues.filter((i) => i.status.category === "done")).toHaveLength(16);
    expect(issues.filter((i) => i.status.name === "Resolved").map((i) => i.key)).toEqual(["SHIP-3", "SHIP-9"]);
    expect(issues.filter((i) => i.priority === "Highest" && i.status.category !== "done").map((i) => i.key)).toEqual(["SHIP-14"]);
    expect(issues.filter((i) => i.flagged).map((i) => i.key)).toEqual(["SHIP-17"]);
    expect(await j.searchByFixVersion("SHIP", "2.5")).toHaveLength(20);
  });

  it("returns copies, so callers can't mutate the fake's state", async () => {
    const j = new FakeJira();
    const a = (await j.getIssue("SHIP-3"))!;
    a.status.name = "Done";
    expect((await j.getIssue("SHIP-3"))!.status.name).toBe("Resolved");
    expect(await j.getIssue("SHIP-999")).toBeNull();
  });

  it("permissions per user", async () => {
    const j = new FakeJira();
    const all = ["TRANSITION_ISSUES", "ADMINISTER_PROJECTS", "BROWSE_PROJECTS"] as const;
    expect(await j.userPermissions(mira.accountId, { issueKey: "SHIP-3" }, all)).toEqual({ TRANSITION_ISSUES: true, ADMINISTER_PROJECTS: false, BROWSE_PROJECTS: true });
    expect(await j.userPermissions(alex.accountId, { projectKey: "SHIP" }, all)).toEqual({ TRANSITION_ISSUES: true, ADMINISTER_PROJECTS: true, BROWSE_PROJECTS: true });
    expect((await j.userPermissions(viewer.accountId, { issueKey: "SHIP-3" }, all)).TRANSITION_ISSUES).toBe(false);
    expect((await j.userPermissions("acc-stranger", { issueKey: "SHIP-3" }, all)).BROWSE_PROJECTS).toBe(false);
  });
});

describe("FakeJira.send: the only write path", () => {
  it("applies a transition and bumps updated", async () => {
    const j = new FakeJira();
    const before = (await j.getIssue("SHIP-3"))!;
    const r = await j.send({ method: "POST", path: "/rest/api/3/issue/SHIP-3/transitions", body: { transition: { id: "31" } } });
    expect(r.status).toBe(204);
    const after = (await j.getIssue("SHIP-3"))!;
    expect(after.status).toEqual({ name: "Done", category: "done" });
    expect(after.resolution).toBe("Done");
    expect(after.updated > before.updated).toBe(true);
    expect(j.writes).toHaveLength(1);
  });

  it("rejects an unknown transition id with 400 and changes nothing", async () => {
    const j = new FakeJira();
    const r = await j.send({ method: "POST", path: "/rest/api/3/issue/SHIP-3/transitions", body: { transition: { id: "999" } } });
    expect(r.status).toBe(400);
    expect((await j.getIssue("SHIP-3"))!.status.name).toBe("Resolved");
  });

  it("edits fields (assignee, priority, labels, fixVersions)", async () => {
    const j = new FakeJira();
    await j.send({ method: "PUT", path: "/rest/api/3/issue/SHIP-14", body: { fields: { fixVersions: [{ name: "2.5" }], priority: { name: "High" }, labels: ["moved"], assignee: { accountId: "acc-sam" } } } });
    expect(await j.getIssue("SHIP-14")).toMatchObject({ fixVersions: ["2.5"], priority: "High", labels: ["moved"], assigneeAccountId: "acc-sam" });
  });

  it("adds comments and issue properties", async () => {
    const j = new FakeJira();
    expect((await j.send({ method: "POST", path: "/rest/api/3/issue/SHIP-14/comment", body: { body: { type: "doc", version: 1, content: [] } } })).status).toBe(201);
    expect((await j.send({ method: "PUT", path: "/rest/api/3/issue/SHIP-14/properties/countersign", body: { proposals: ["CS-8"] } })).status).toBe(200);
    expect(j.comments("SHIP-14")).toHaveLength(1);
    expect(j.property("SHIP-14", "countersign")).toEqual({ proposals: ["CS-8"] });
  });

  it("releases a version", async () => {
    const j = new FakeJira();
    expect((await j.send({ method: "PUT", path: "/rest/api/3/version/10024", body: { released: true, releaseDate: "2026-12-03" } })).status).toBe(200);
    expect((await j.listVersions("SHIP")).find((v) => v.name === "2.4")).toMatchObject({ released: true });
  });

  it("404 for unknown issues, versions or paths; 405 for unsupported methods", async () => {
    const j = new FakeJira();
    expect((await j.send({ method: "POST", path: "/rest/api/3/issue/SHIP-999/transitions", body: { transition: { id: "31" } } })).status).toBe(404);
    expect((await j.send({ method: "PUT", path: "/rest/api/3/version/1", body: { released: true } })).status).toBe(404);
    expect((await j.send({ method: "POST", path: "/rest/api/3/project", body: {} })).status).toBe(404);
    expect((await j.send({ method: "DELETE", path: "/rest/api/3/issue/SHIP-3" })).status).toBe(405);
  });

  it("touch() simulates a manual edit (drift), failNext() injects failures", async () => {
    const j = new FakeJira();
    const before = (await j.getIssue("SHIP-9"))!.updated;
    j.touch("SHIP-9", { summary: "edited by a human" });
    expect((await j.getIssue("SHIP-9"))!.updated).not.toBe(before);
    j.failNext(1, 500);
    expect((await j.send({ method: "POST", path: "/rest/api/3/issue/SHIP-3/transitions", body: { transition: { id: "31" } } })).status).toBe(500);
    expect((await j.getIssue("SHIP-3"))!.status.name).toBe("Resolved");
  });

  it("transitions list comes from the workflow", async () => {
    const j = new FakeJira();
    expect((await j.getTransitions("SHIP-3")).map((t) => t.toStatus)).toContain("Done");
    expect(await j.getTransitions("SHIP-999")).toEqual([]);
  });
});

describe("cachedReads (propose-time read cache)", () => {
  it("reads each issue/transition list once and refuses writes", async () => {
    const { cachedReads } = await import("../../src/adapters/read-cache");
    const { FakeJira } = await import("../../src/adapters/fake-jira");
    const jira = new FakeJira();
    const c = cachedReads(jira);
    await Promise.all([c.getIssue("SHIP-3"), c.getIssue("SHIP-3"), c.getIssue("SHIP-9")]);
    await c.getTransitions("SHIP-3");
    await c.getTransitions("SHIP-3");
    expect(jira.reads.filter((r) => r === "issue:SHIP-3")).toHaveLength(1);
    await expect(c.send({ method: "PUT", path: "/rest/api/3/issue/SHIP-3", body: {} } as never)).rejects.toThrow(/read-only/);
    expect(jira.writes).toEqual([]);
  });
});
