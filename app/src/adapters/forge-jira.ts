/**
 * JiraClient on Forge (docs/forge-notes.md):
 *   - reads and writes as the app (api.asApp().requestJira);
 *   - permission checks as the signed-in user only (api.asUser() + /mypermissions), failing closed;
 *   - every path is rebuilt with the route`` template (it encodes parameters);
 *   - send() accepts only the five call shapes Countersign plans, re-parsed and rebuilt here
 *     (defence in depth on top of the payload hash).
 */
import defaultApi, { route as defaultRoute } from "@forge/api";
import { ISSUE_KEY_RE } from "../core/policy";
import type { OpCall } from "../core/hash";
import type { JiraClient, JiraIssue, JiraTransition, JiraVersion, Permission, SearchResult, SendResult, StatusCategory } from "./ports";

type Requester = { requestJira: (r: never, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; json(): Promise<unknown>; text(): Promise<string> }> };
export interface ForgeApiLike {
  asApp(): Requester;
  asUser(): Requester;
}
type RouteFn = (strings: TemplateStringsArray, ...values: unknown[]) => never;

const PROJECT_RE = /^[A-Z][A-Z0-9_]{0,9}$/;
const VERSION_NAME_RE = /^[^"\\\n\r]{1,255}$/;
const BASE_FIELDS = ["summary", "issuetype", "status", "resolution", "priority", "assignee", "labels", "fixVersions", "project", "updated", "issuelinks"];
const JSON_HEADERS = { Accept: "application/json", "Content-Type": "application/json" };

interface RawIssue {
  id: string;
  key: string;
  fields: Record<string, any>;
}

export class ForgeJiraClient implements JiraClient {
  private readonly api: ForgeApiLike;
  private readonly route: RouteFn;
  private flaggedField: string | null | undefined;

  constructor(private readonly currentAccountId: string, deps: { api?: ForgeApiLike; route?: RouteFn } = {}) {
    this.api = deps.api ?? (defaultApi as unknown as ForgeApiLike);
    this.route = deps.route ?? (defaultRoute as unknown as RouteFn);
  }

  private async json<T>(who: "app" | "user", r: never, init?: Parameters<Requester["requestJira"]>[1]): Promise<{ status: number; body: T | null }> {
    const res = await (who === "app" ? this.api.asApp() : this.api.asUser()).requestJira(r, init);
    const text = await res.text();
    let body: T | null = null;
    try {
      body = text ? (JSON.parse(text) as T) : null;
    } catch {
      body = null;
    }
    return { status: res.status, body };
  }

  private async flagged(): Promise<string | null> {
    if (this.flaggedField === undefined) {
      const r = await this.json<Array<{ id: string; name: string }>>("app", this.route`/rest/api/3/field`);
      this.flaggedField = (r.status === 200 && r.body?.find((f) => f.name === "Flagged")?.id) || null;
    }
    return this.flaggedField;
  }

  private async fieldList() {
    const f = await this.flagged();
    return (f ? [...BASE_FIELDS, f] : BASE_FIELDS).join(",");
  }

  private toIssue(raw: RawIssue, flaggedField: string | null): JiraIssue {
    const f = raw.fields;
    const category = (f.status?.statusCategory?.key ?? "indeterminate") as StatusCategory;
    const blockedBy = ((f.issuelinks ?? []) as any[])
      .filter((l) => l?.type?.inward === "is blocked by" && l.inwardIssue && l.inwardIssue.fields?.status?.statusCategory?.key !== "done")
      .map((l) => String(l.inwardIssue.key));
    const flag = flaggedField ? f[flaggedField] : null;
    return {
      key: raw.key,
      id: String(raw.id),
      projectKey: f.project?.key ?? raw.key.split("-")[0]!,
      summary: String(f.summary ?? ""),
      issueType: f.issuetype?.name ?? "",
      status: { name: f.status?.name ?? "", category: ["new", "indeterminate", "done"].includes(category) ? category : "indeterminate" },
      resolution: f.resolution?.name ?? null,
      priority: f.priority?.name ?? "",
      assigneeAccountId: f.assignee?.accountId ?? null,
      labels: Array.isArray(f.labels) ? f.labels.map(String) : [],
      fixVersions: Array.isArray(f.fixVersions) ? f.fixVersions.map((v: { name: string }) => v.name) : [],
      flagged: Array.isArray(flag) ? flag.length > 0 : !!flag,
      blockedBy,
      updated: String(f.updated ?? ""),
    };
  }

  async getIssue(key: string): Promise<JiraIssue | null> {
    if (!ISSUE_KEY_RE.test(key)) return null;
    const fields = await this.fieldList();
    const r = await this.json<RawIssue>("app", this.route`/rest/api/3/issue/${key}?fields=${fields}`);
    if (r.status !== 200 || !r.body) return null;
    return this.toIssue(r.body, await this.flagged());
  }

  async searchByFixVersion(projectKey: string, versionName: string): Promise<SearchResult> {
    if (!PROJECT_RE.test(projectKey)) throw new Error("invalid project key");
    if (!VERSION_NAME_RE.test(versionName)) throw new Error("invalid version name");
    const fields = (await this.fieldList()).split(",");
    const flaggedField = await this.flagged();
    const out: JiraIssue[] = [];
    let nextPageToken: string | undefined;
    for (let page = 0; page < 10; page++) {
      const body = { jql: `project = "${projectKey}" AND fixVersion = "${versionName}" ORDER BY key ASC`, fields, maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}) };
      const r = await this.json<{ issues?: RawIssue[]; nextPageToken?: string }>("app", this.route`/rest/api/3/search/jql`, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
      if (r.status !== 200 || !r.body) throw new Error(`Jira search failed (${r.status})`);
      out.push(...(r.body.issues ?? []).map((i) => this.toIssue(i, flaggedField)));
      nextPageToken = r.body.nextPageToken;
      if (!nextPageToken) break;
    }
    // D2 (found on the site): a version with more than 10 pages used to be cut off silently.
    return Object.assign(out, { truncated: !!nextPageToken });
  }

  async listVersions(projectKey: string): Promise<JiraVersion[]> {
    if (!PROJECT_RE.test(projectKey)) return [];
    const r = await this.json<Array<{ id: string; name: string; released?: boolean; releaseDate?: string }>>("app", this.route`/rest/api/3/project/${projectKey}/versions`);
    if (r.status !== 200 || !r.body) return [];
    return r.body.map((v) => ({ id: String(v.id), name: v.name, projectKey, released: !!v.released, ...(v.releaseDate ? { releaseDate: v.releaseDate } : {}) }));
  }

  async getTransitions(issueKey: string): Promise<JiraTransition[]> {
    if (!ISSUE_KEY_RE.test(issueKey)) return [];
    const r = await this.json<{ transitions?: Array<{ id: string; name: string; to: { name: string } }> }>("app", this.route`/rest/api/3/issue/${issueKey}/transitions`);
    return (r.body?.transitions ?? []).map((t) => ({ id: String(t.id), name: t.name, toStatus: t.to?.name ?? "" }));
  }

  /** GET /rest/api/3/issue/{key}/comment/{id} as the app (read:jira-work); null unless 200. */
  async getComment(issueKey: string, commentId: string): Promise<{ id: string; body: unknown } | null> {
    if (!ISSUE_KEY_RE.test(issueKey) || !/^\d{1,18}$/.test(commentId)) return null;
    const r = await this.json<{ id?: string | number; body?: unknown }>("app", this.route`/rest/api/3/issue/${issueKey}/comment/${commentId}`);
    if (r.status !== 200 || !r.body || r.body.id === undefined) return null;
    return { id: String(r.body.id), body: r.body.body ?? null };
  }

  async userPermissions(accountId: string, scope: { issueKey: string } | { projectKey: string }, perms: readonly Permission[]) {
    const none = Object.fromEntries(perms.map((p) => [p, false])) as Record<Permission, boolean>;
    // asUser() acts for the signed-in user only: never answer for anyone else.
    if (!accountId || accountId !== this.currentAccountId) return none;
    const list = perms.join(",");
    let r;
    try {
      if ("issueKey" in scope) {
        if (!ISSUE_KEY_RE.test(scope.issueKey)) return none;
        r = await this.json<{ permissions?: Record<string, { havePermission?: boolean }> }>("user", this.route`/rest/api/3/mypermissions?permissions=${list}&issueKey=${scope.issueKey}`);
      } else if (scope.projectKey === "*") {
        r = await this.json<{ permissions?: Record<string, { havePermission?: boolean }> }>("user", this.route`/rest/api/3/mypermissions?permissions=${list}`);
      } else {
        if (!PROJECT_RE.test(scope.projectKey)) return none;
        r = await this.json<{ permissions?: Record<string, { havePermission?: boolean }> }>("user", this.route`/rest/api/3/mypermissions?permissions=${list}&projectKey=${scope.projectKey}`);
      }
    } catch (e) {
      // The user hasn't granted Countersign access yet: let Forge's error through so Jira shows its
      // "Allow access" prompt. Swallowing it told the second user "no permission" (found on the site).
      if ((e as { name?: string })?.name === "NEEDS_AUTHENTICATION_ERR") throw e;
      return none;
    }
    if (r.status !== 200 || !r.body?.permissions) return none;
    return Object.fromEntries(perms.map((p) => [p, r.body!.permissions![p]?.havePermission === true])) as Record<Permission, boolean>;
  }

  async send(op: OpCall): Promise<SendResult> {
    const refuse = { status: 400, body: { errorMessages: ["Countersign refused a call it doesn't know how to make"] } };
    const body = JSON.stringify(op.body ?? {});
    const init = { method: op.method, headers: JSON_HEADERS, body };
    let m: RegExpExecArray | null;
    let r: never;
    if (op.method === "POST" && (m = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)\/transitions$/.exec(op.path))) r = this.route`/rest/api/3/issue/${m[1]}/transitions`;
    else if (op.method === "PUT" && (m = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)$/.exec(op.path))) r = this.route`/rest/api/3/issue/${m[1]}`;
    else if (op.method === "POST" && (m = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)\/comment$/.exec(op.path))) r = this.route`/rest/api/3/issue/${m[1]}/comment`;
    else if (op.method === "PUT" && (m = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)\/properties\/countersign$/.exec(op.path))) r = this.route`/rest/api/3/issue/${m[1]}/properties/countersign`;
    else if (op.method === "PUT" && (m = /^\/rest\/api\/3\/version\/(\d{1,18})$/.exec(op.path))) r = this.route`/rest/api/3/version/${m[1]}`;
    else return refuse;
    if (m[1] && !/^\d+$/.test(m[1]) && !ISSUE_KEY_RE.test(m[1])) return refuse;
    const res = await this.json<unknown>("app", r, init);
    return { status: res.status, ...(res.body === null ? {} : { body: res.body }) };
  }
}
