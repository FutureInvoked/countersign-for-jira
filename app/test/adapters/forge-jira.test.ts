import { describe, expect, it } from "vitest";
import { ForgeJiraClient, type ForgeApiLike } from "../../src/adapters/forge-jira";

type Call = { who: "app" | "user"; path: string; init?: { method?: string; body?: string } };

/** route`` stand-in: encodes interpolations exactly like @forge/api's route does. */
const route = (strings: TemplateStringsArray, ...vals: unknown[]) =>
  ({ value: strings.reduce((a, s, i) => a + s + (i < vals.length ? encodeURIComponent(String(vals[i])) : ""), "") }) as never;

function fakeApi(responder: (c: Call) => { status: number; body?: unknown }) {
  const calls: Call[] = [];
  const make = (who: Call["who"]) => ({
    requestJira: async (r: { value: string }, init?: Call["init"]) => {
      const c = { who, path: r.value, init };
      calls.push(c);
      const res = responder(c);
      return { ok: res.status < 300, status: res.status, statusText: "", json: async () => res.body, text: async () => (res.body === undefined ? "" : JSON.stringify(res.body)) };
    },
  });
  const api: ForgeApiLike = { asApp: () => make("app") as never, asUser: () => make("user") as never };
  return { api, calls };
}

const ISSUE = {
  id: "20003",
  key: "SHIP-3",
  fields: {
    summary: "Export CSV with BOM",
    issuetype: { name: "Story" },
    status: { name: "In Review", statusCategory: { key: "indeterminate" } },
    resolution: null,
    priority: { name: "Medium" },
    assignee: { accountId: "acc-mira" },
    labels: ["x"],
    fixVersions: [{ name: "2.4" }],
    project: { key: "SHIP" },
    updated: "2026-11-30T09:03:00.000+0000",
    customfield_10021: [{ value: "Impediment" }],
    issuelinks: [
      { type: { inward: "is blocked by" }, inwardIssue: { key: "SHIP-40", fields: { status: { statusCategory: { key: "new" } } } } },
      { type: { inward: "is blocked by" }, inwardIssue: { key: "SHIP-41", fields: { status: { statusCategory: { key: "done" } } } } },
      { type: { inward: "relates to" }, inwardIssue: { key: "SHIP-42", fields: { status: { statusCategory: { key: "new" } } } } },
    ],
  },
};
const FIELDS = [{ id: "customfield_10021", name: "Flagged" }, { id: "summary", name: "Summary" }];

describe("ForgeJiraClient (reads as the app)", () => {
  it("maps an issue: status category, flagged via the Flagged field, unresolved blockers only", async () => {
    const { api, calls } = fakeApi((c) => (c.path.startsWith("/rest/api/3/field") ? { status: 200, body: FIELDS } : { status: 200, body: ISSUE }));
    const j = new ForgeJiraClient("acc-mira", { api, route });
    const i = await j.getIssue("SHIP-3");
    expect(i).toEqual({
      key: "SHIP-3", id: "20003", projectKey: "SHIP", summary: "Export CSV with BOM", issueType: "Story",
      status: { name: "In Review", category: "indeterminate" }, resolution: null, priority: "Medium", assigneeAccountId: "acc-mira",
      labels: ["x"], fixVersions: ["2.4"], flagged: true, blockedBy: ["SHIP-40"], updated: "2026-11-30T09:03:00.000+0000",
    });
    expect(calls.every((c) => c.who === "app")).toBe(true);
    expect(calls.at(-1)!.path).toMatch(/^\/rest\/api\/3\/issue\/SHIP-3\?fields=/);
  });

  it("404 → null; refuses bad keys without calling Jira", async () => {
    const { api, calls } = fakeApi((c) => (c.path.startsWith("/rest/api/3/field") ? { status: 200, body: FIELDS } : { status: 404 }));
    const j = new ForgeJiraClient("acc-mira", { api, route });
    expect(await j.getIssue("SHIP-999")).toBeNull();
    const before = calls.length;
    expect(await j.getIssue("SHIP-1/../x")).toBeNull();
    expect(calls.length).toBe(before);
  });

  it("searches a fix version with JQL, following nextPageToken", async () => {
    let page = 0;
    const { api, calls } = fakeApi((c) => {
      if (c.path.startsWith("/rest/api/3/field")) return { status: 200, body: FIELDS };
      page++;
      return { status: 200, body: page === 1 ? { issues: [ISSUE], nextPageToken: "p2" } : { issues: [{ ...ISSUE, key: "SHIP-9", id: "20009" }] } };
    });
    const j = new ForgeJiraClient("acc-mira", { api, route });
    const r = await j.searchByFixVersion("SHIP", "2.4");
    expect(r.map((i) => i.key)).toEqual(["SHIP-3", "SHIP-9"]);
    const posts = calls.filter((c) => c.path === "/rest/api/3/search/jql");
    expect(JSON.parse(posts[0]!.init!.body!)).toMatchObject({ jql: 'project = "SHIP" AND fixVersion = "2.4" ORDER BY key ASC', maxResults: 100 });
    expect(JSON.parse(posts[1]!.init!.body!)).toMatchObject({ nextPageToken: "p2" });
  });

  it("refuses version names that could break out of the JQL string", async () => {
    const { api, calls } = fakeApi(() => ({ status: 200, body: FIELDS }));
    const j = new ForgeJiraClient("acc-mira", { api, route });
    await expect(j.searchByFixVersion("SHIP", '2.4" OR project = OPS')).rejects.toThrow(/version name/);
    expect(calls.filter((c) => c.path.includes("search"))).toEqual([]);
  });

  it("lists versions and transitions", async () => {
    const { api } = fakeApi((c) =>
      c.path.endsWith("/versions") ? { status: 200, body: [{ id: "10024", name: "2.4", released: false, releaseDate: "2026-12-03" }] }
      : { status: 200, body: { transitions: [{ id: "31", name: "Done", to: { name: "Done" } }] } });
    const j = new ForgeJiraClient("acc-mira", { api, route });
    expect(await j.listVersions("SHIP")).toEqual([{ id: "10024", name: "2.4", projectKey: "SHIP", released: false, releaseDate: "2026-12-03" }]);
    expect(await j.getTransitions("SHIP-3")).toEqual([{ id: "31", name: "Done", toStatus: "Done" }]);
  });

  it("A-49 reads one comment back by id as the app; 404 → null; bad ids never reach Jira", async () => {
    const doc = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }] };
    const { api, calls } = fakeApi((c) => (c.path.endsWith("/comment/10001") ? { status: 200, body: { id: "10001", body: doc, author: {} } } : { status: 404 }));
    const j = new ForgeJiraClient("acc-mira", { api, route });
    expect(await j.getComment("SHIP-3", "10001")).toEqual({ id: "10001", body: doc });
    expect(calls.at(-1)).toMatchObject({ who: "app", path: "/rest/api/3/issue/SHIP-3/comment/10001" });
    expect(await j.getComment("SHIP-3", "10002")).toBeNull();
    const before = calls.length;
    expect(await j.getComment("SHIP-3", "1/../../x")).toBeNull();
    expect(await j.getComment("SHIP-1/../x", "10001")).toBeNull();
    expect(calls.length).toBe(before);
  });
});

describe("ForgeJiraClient.userPermissions (as the signed-in user only)", () => {
  it("calls mypermissions as the user and maps havePermission", async () => {
    const { api, calls } = fakeApi(() => ({ status: 200, body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, TRANSITION_ISSUES: { havePermission: false } } } }));
    const j = new ForgeJiraClient("acc-mira", { api, route });
    expect(await j.userPermissions("acc-mira", { issueKey: "SHIP-3" }, ["BROWSE_PROJECTS", "TRANSITION_ISSUES"])).toEqual({ BROWSE_PROJECTS: true, TRANSITION_ISSUES: false });
    expect(calls[0]).toMatchObject({ who: "user", path: "/rest/api/3/mypermissions?permissions=BROWSE_PROJECTS%2CTRANSITION_ISSUES&issueKey=SHIP-3" });
  });

  it("fails closed for anyone but the signed-in user, and on errors", async () => {
    const { api, calls } = fakeApi(() => ({ status: 401 }));
    const j = new ForgeJiraClient("acc-mira", { api, route });
    expect(await j.userPermissions("acc-alex", { projectKey: "SHIP" }, ["BROWSE_PROJECTS"])).toEqual({ BROWSE_PROJECTS: false });
    expect(calls).toEqual([]);
    expect(await j.userPermissions("acc-mira", { projectKey: "SHIP" }, ["BROWSE_PROJECTS"])).toEqual({ BROWSE_PROJECTS: false });
    expect(await new ForgeJiraClient("", { api, route }).userPermissions("", { projectKey: "SHIP" }, ["BROWSE_PROJECTS"])).toEqual({ BROWSE_PROJECTS: false });
  });

  it("global ADMINISTER checks omit the project", async () => {
    const { api, calls } = fakeApi(() => ({ status: 200, body: { permissions: { ADMINISTER: { havePermission: true } } } }));
    await new ForgeJiraClient("acc-alex", { api, route }).userPermissions("acc-alex", { projectKey: "*" }, ["ADMINISTER"]);
    expect(calls[0]!.path).toBe("/rest/api/3/mypermissions?permissions=ADMINISTER");
  });
});

describe("ForgeJiraClient.send (writes as the app, known shapes only)", () => {
  it.each([
    [{ method: "POST", path: "/rest/api/3/issue/SHIP-3/transitions", body: { transition: { id: "31" } } }],
    [{ method: "PUT", path: "/rest/api/3/issue/SHIP-14", body: { fields: { priority: { name: "High" } } } }],
    [{ method: "POST", path: "/rest/api/3/issue/SHIP-14/comment", body: { body: { type: "doc", version: 1, content: [] } } }],
    [{ method: "PUT", path: "/rest/api/3/issue/SHIP-14/properties/countersign", body: { a: 1 } }],
    [{ method: "PUT", path: "/rest/api/3/version/10024", body: { released: true } }],
  ] as const)("sends %o through route`` as the app", async (op) => {
    const { api, calls } = fakeApi(() => ({ status: 204 }));
    const r = await new ForgeJiraClient("", { api, route }).send(op as never);
    expect(r.status).toBe(204);
    expect(calls[0]).toMatchObject({ who: "app", path: op.path, init: { method: op.method, body: JSON.stringify(op.body) } });
  });

  it.each([
    [{ method: "DELETE", path: "/rest/api/3/issue/SHIP-3" }],
    [{ method: "POST", path: "/rest/api/3/project", body: {} }],
    [{ method: "PUT", path: "/rest/api/3/issue/SHIP-3/properties/other" , body: {} }],
    [{ method: "PUT", path: "/rest/api/3/issue/SHIP-3/../../user", body: {} }],
    [{ method: "POST", path: "https://evil.example.com/rest/api/3/issue/SHIP-3/transitions", body: {} }],
  ])("refuses %o without calling Jira", async (op) => {
    const { api, calls } = fakeApi(() => ({ status: 204 }));
    const r = await new ForgeJiraClient("", { api, route }).send(op as never);
    expect(r.status).toBe(400);
    expect(calls).toEqual([]);
  });
});

describe("D2: search marks results cut off at the page limit", () => {
  it("sets truncated when Jira still offers a next page after the last page we read", async () => {
    const { api } = fakeApi((c) => (c.path.startsWith("/rest/api/3/field") ? { status: 200, body: FIELDS } : { status: 200, body: { issues: [ISSUE], nextPageToken: "more" } }));
    const r = await new ForgeJiraClient("acc-mira", { api, route }).searchByFixVersion("SHIP", "2.4");
    expect(r.truncated).toBe(true);
    const { api: api2 } = fakeApi((c) => (c.path.startsWith("/rest/api/3/field") ? { status: 200, body: FIELDS } : { status: 200, body: { issues: [ISSUE] } }));
    expect((await new ForgeJiraClient("acc-mira", { api: api2, route }).searchByFixVersion("SHIP", "2.4")).truncated).toBe(false);
  });
});

describe("consent: a user who hasn't granted the app access yet (found on the site with the second user)", () => {
  const needsAuth = () => Object.assign(new Error("Authentication Required"), { name: "NEEDS_AUTHENTICATION_ERR", status: 401 });

  it("lets Forge's NEEDS_AUTHENTICATION_ERR through so Jira can show its Allow access prompt", async () => {
    const api: ForgeApiLike = {
      asApp: () => ({ requestJira: async () => { throw new Error("not used"); } }) as never,
      asUser: () => ({ requestJira: async () => { throw needsAuth(); } }) as never,
    };
    await expect(new ForgeJiraClient("acc-sam", { api, route }).userPermissions("acc-sam", { issueKey: "SHIP-3" }, ["TRANSITION_ISSUES"]))
      .rejects.toMatchObject({ name: "NEEDS_AUTHENTICATION_ERR" });
  });

  it("any other failure still fails closed (no permission), never open", async () => {
    const api: ForgeApiLike = {
      asApp: () => ({ requestJira: async () => { throw new Error("not used"); } }) as never,
      asUser: () => ({ requestJira: async () => { throw new Error("socket hang up"); } }) as never,
    };
    expect(await new ForgeJiraClient("acc-sam", { api, route }).userPermissions("acc-sam", { issueKey: "SHIP-3" }, ["TRANSITION_ISSUES"])).toEqual({ TRANSITION_ISSUES: false });
  });
});
