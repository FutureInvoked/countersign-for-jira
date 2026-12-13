/**
 * SeedClient over the Jira Cloud REST API v3 with basic auth (email + API token), for the local
 * seed script only. Refuses any host that isn't https://<name>.atlassian.net. Error messages never
 * contain the token or the Authorization header.
 */
import type { SeedClient } from "./seed";

export class SeedConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedConfigError";
  }
}

const SITE_RE = /^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/;

export class RestSeedClient implements SeedClient {
  private readonly base: string;
  private readonly auth: string;
  private flaggedField: string | null | undefined;

  constructor(cfg: { site: string; email: string; token: string }, private readonly fetchImpl: typeof fetch = fetch) {
    const host = cfg.site.replace(/^https:\/\//, "").replace(/\/+$/, "");
    if (!SITE_RE.test(host)) throw new SeedConfigError("JIRA_SITE must be your dev site host, like name.atlassian.net (https only)");
    if (!cfg.email || !cfg.token) throw new SeedConfigError("JIRA_EMAIL and JIRA_API_TOKEN must be set in repo/.env");
    this.base = `https://${host}/rest/api/3`;
    this.auth = `Basic ${Buffer.from(`${cfg.email}:${cfg.token}`).toString("base64")}`;
  }

  private async call<T>(method: string, path: string, body?: unknown, okStatuses = [200, 201, 204]): Promise<{ status: number; data: T | null }> {
    const res = await this.fetchImpl(`${this.base}${path}`, {
      method,
      headers: { Authorization: this.auth, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const data = text ? (JSON.parse(text) as T) : null;
    if (!okStatuses.includes(res.status)) {
      const msg = (data as { errorMessages?: string[]; errors?: Record<string, string> } | null);
      const detail = [...(msg?.errorMessages ?? []), ...Object.values(msg?.errors ?? {})].join("; ").slice(0, 300);
      throw new Error(`Jira ${method} ${path} → ${res.status}${detail ? `: ${detail}` : ""}`);
    }
    return { status: res.status, data };
  }

  async myself() {
    return (await this.call<{ accountId: string }>("GET", "/myself")).data!;
  }

  async getProject(key: string) {
    const r = await this.call<{ id: string; key: string }>("GET", `/project/${encodeURIComponent(key)}`, undefined, [200, 404]);
    return r.status === 404 ? null : { id: r.data!.id, key: r.data!.key };
  }

  async createProject(key: string, name: string, leadAccountId: string) {
    const r = await this.call<{ id: number; key: string }>("POST", "/project", {
      key, name, leadAccountId, projectTypeKey: "software", assigneeType: "UNASSIGNED",
      projectTemplateKey: "com.pyxis.greenhopper.jira:gh-simplified-scrum-classic",
    });
    return { id: String(r.data!.id), key: r.data!.key };
  }

  async listVersions(projectKey: string) {
    return ((await this.call<Array<{ id: string; name: string }>>("GET", `/project/${encodeURIComponent(projectKey)}/versions`)).data ?? []).map((v) => ({ id: v.id, name: v.name }));
  }

  async createVersion(projectId: string, name: string, releaseDate?: string) {
    const r = await this.call<{ id: string; name: string }>("POST", "/version", { name, projectId: Number(projectId), released: false, ...(releaseDate ? { releaseDate } : {}) });
    return { id: r.data!.id, name: r.data!.name };
  }

  async findIssueByLabel(projectKey: string, label: string) {
    const r = await this.call<{ issues: Array<{ key: string; fields: { status: { name: string } } }> }>("POST", "/search/jql", {
      jql: `project = "${projectKey}" AND labels = "${label}"`, fields: ["status"], maxResults: 1,
    });
    const i = r.data?.issues?.[0];
    return i ? { key: i.key, status: i.fields.status.name } : null;
  }

  async createIssue(f: Parameters<SeedClient["createIssue"]>[0]) {
    const fields = (issueType: string) => ({
      project: { key: f.projectKey }, summary: f.summary, issuetype: { name: issueType }, priority: { name: f.priority },
      labels: f.labels, fixVersions: [{ name: f.fixVersion }], ...(f.assigneeAccountId ? { assignee: { accountId: f.assigneeAccountId } } : {}),
    });
    try {
      return { key: (await this.call<{ key: string }>("POST", "/issue", { fields: fields(f.issueType) })).data!.key };
    } catch (e) {
      if (f.issueType === "Task") throw e;
      return { key: (await this.call<{ key: string }>("POST", "/issue", { fields: fields("Task") })).data!.key };
    }
  }

  async transitionTo(key: string, chain: string[]) {
    const r = await this.call<{ transitions: Array<{ id: string; to: { name: string } }> }>("GET", `/issue/${encodeURIComponent(key)}/transitions`);
    const available = r.data?.transitions ?? [];
    for (const name of chain) {
      const t = available.find((x) => x.to.name.toLowerCase() === name.toLowerCase());
      if (t) {
        await this.call("POST", `/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: t.id } });
        return t.to.name;
      }
    }
    return null;
  }

  async setFlagged(key: string) {
    if (this.flaggedField === undefined) {
      const fields = (await this.call<Array<{ id: string; name: string }>>("GET", "/field")).data ?? [];
      this.flaggedField = fields.find((x) => x.name === "Flagged")?.id ?? null;
    }
    if (!this.flaggedField) return false;
    await this.call("PUT", `/issue/${encodeURIComponent(key)}`, { fields: { [this.flaggedField]: [{ value: "Impediment" }] } });
    return true;
  }
}
