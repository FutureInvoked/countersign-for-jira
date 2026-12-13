import { describe, expect, it, vi } from "vitest";
import { classify } from "../src/core/evidence";
import { shipIssues } from "../src/fixtures/ship";
import { RestSeedClient, SeedConfigError } from "../src/seed/rest-client";
import { runSeed, type SeedClient } from "../src/seed/seed";

type FakeIssue = { key: string; summary: string; status: string; labels: string[]; fixVersion: string; priority: string; assignee: string | null; flagged: boolean };

class FakeSeedClient implements SeedClient {
  project: { id: string; key: string } | null = null;
  versions: Array<{ id: string; name: string }> = [];
  issues: FakeIssue[] = [];
  writes = 0;
  constructor(private workflow: string[] = ["To Do", "In Progress", "In Review", "Resolved", "Done", "Closed"], existingProject = false) {
    if (existingProject) this.project = { id: "10000", key: "SHIP" };
  }
  async myself() { return { accountId: "acc-owner" }; }
  async getProject() { return this.project; }
  async createProject(key: string) { this.writes++; this.project = { id: "10000", key }; return this.project; }
  async listVersions() { return [...this.versions]; }
  async createVersion(_p: string, name: string) { this.writes++; const v = { id: String(10024 + this.versions.length), name }; this.versions.push(v); return v; }
  async findIssueByLabel(_p: string, label: string) { const i = this.issues.find((x) => x.labels.includes(label)); return i ? { key: i.key, status: i.status } : null; }
  async createIssue(f: { summary: string; labels: string[]; fixVersion: string; priority: string; assigneeAccountId: string | null }) {
    this.writes++;
    const i: FakeIssue = { key: `SHIP-${this.issues.length + 1}`, summary: f.summary, status: "To Do", labels: f.labels, fixVersion: f.fixVersion, priority: f.priority, assignee: f.assigneeAccountId, flagged: false };
    this.issues.push(i);
    return { key: i.key };
  }
  async transitionTo(key: string, chain: string[]) {
    const target = chain.find((s) => this.workflow.includes(s));
    if (!target) return null;
    this.writes++;
    this.issues.find((i) => i.key === key)!.status = target;
    return target;
  }
  async setFlagged(key: string) { this.writes++; this.issues.find((i) => i.key === key)!.flagged = true; return true; }
}

describe("runSeed (P1 offline half)", () => {
  it("fresh site with the full workflow: project, 2 versions, 40 issues in the demo states", async () => {
    const c = new FakeSeedClient();
    const r = await runSeed(c, { apply: true });
    expect(c.project?.key).toBe("SHIP");
    expect(c.versions.map((v) => v.name)).toEqual(["2.4", "2.5"]);
    expect(c.issues).toHaveLength(40);
    const want = shipIssues();
    for (const w of want) {
      const got = c.issues.find((i) => i.key === w.key)!;
      expect(got.status, w.key).toBe(w.status.name);
      expect(got.fixVersion).toBe(w.fixVersions[0]);
      expect(got.flagged).toBe(w.flagged);
    }
    expect(r.fallbacks).toEqual([]);
    expect(r.created).toBe(40);
  });

  it("is idempotent: a second run creates nothing", async () => {
    const c = new FakeSeedClient();
    await runSeed(c, { apply: true });
    const writes = c.writes;
    const r = await runSeed(c, { apply: true });
    expect(c.writes).toBe(writes);
    expect(r.created).toBe(0);
    expect(r.skipped).toBe(40);
  });

  it("adapts to a simpler workflow and reports each fallback", async () => {
    const c = new FakeSeedClient(["To Do", "In Progress", "In Review", "Done"]);
    const r = await runSeed(c, { apply: true });
    expect(c.issues.find((i) => i.key === "SHIP-3")!.status).toBe("In Review");
    expect(c.issues.find((i) => i.key === "SHIP-5")!.status).toBe("Done"); // Closed → Done
    expect(r.fallbacks).toContainEqual(expect.objectContaining({ key: "SHIP-3", wanted: "Resolved", got: "In Review" }));
  });

  it("dry run reads only", async () => {
    const c = new FakeSeedClient();
    const r = await runSeed(c, { apply: false });
    expect(c.writes).toBe(0);
    expect(r.planned.length).toBeGreaterThan(40);
  });

  it("an existing project is reused, not recreated", async () => {
    const c = new FakeSeedClient(undefined, true);
    await runSeed(c, { apply: true });
    expect(c.writes).toBeGreaterThan(0);
    expect(c.project).toEqual({ id: "10000", key: "SHIP" });
  });
});

describe("readiness on a default Jira workflow", () => {
  it("'In Review' counts as waiting to be closed, so the demo counts hold without a Resolved status", () => {
    const i = { ...shipIssues()[2]!, status: { name: "In Review", category: "indeterminate" as const }, resolution: null };
    expect(classify(i)).toBe("resolved_not_closed");
  });
});

describe("RestSeedClient", () => {
  const env = { site: "countersign-dev.atlassian.net", email: "owner@example.com", token: "secret-token-value" };

  it("refuses anything but an https *.atlassian.net site", () => {
    expect(() => new RestSeedClient({ ...env, site: "evil.example.com" })).toThrow(SeedConfigError);
    expect(() => new RestSeedClient({ ...env, site: "http://x.atlassian.net" })).toThrow(SeedConfigError);
    expect(() => new RestSeedClient({ ...env, token: "" })).toThrow(SeedConfigError);
  });

  it("calls the REST API with basic auth and never puts the token in errors", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ errorMessages: ["nope"] }), { status: 403 });
    });
    const c = new RestSeedClient(env, fetchImpl as unknown as typeof fetch);
    const err = await c.myself().catch((e: Error) => e);
    expect(calls[0]!.url).toBe("https://countersign-dev.atlassian.net/rest/api/3/myself");
    const auth = (calls[0]!.init.headers as Record<string, string>).Authorization;
    expect(auth).toBe(`Basic ${Buffer.from("owner@example.com:secret-token-value").toString("base64")}`);
    expect(String(err)).toMatch(/403/);
    expect(String(err)).not.toContain("secret-token-value");
    expect(String(err)).not.toContain(auth);
  });

  it("transitionTo picks the first available status in the chain", async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/transitions") && (!init || init.method === "GET")) {
        return new Response(JSON.stringify({ transitions: [{ id: "21", to: { name: "In Progress" } }, { id: "31", to: { name: "In Review" } }] }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    });
    const c = new RestSeedClient(env, fetchImpl as unknown as typeof fetch);
    expect(await c.transitionTo("SHIP-3", ["Resolved", "In Review", "In Progress"])).toBe("In Review");
    const post = fetchImpl.mock.calls.find(([, i]) => (i as RequestInit | undefined)?.method === "POST")!;
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ transition: { id: "31" } });
  });
});
