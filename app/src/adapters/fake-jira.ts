/**
 * In-memory Jira for tests and local demos. Behaves like the REST calls in docs/forge-notes.md
 * for the subset Countersign uses. Never shipped as a live data source.
 */
import type { OpCall } from "../core/hash";
import { SHIP_PERMISSIONS, SHIP_STATUSES, SHIP_TRANSITIONS, SHIP_VERSIONS, shipIssues } from "../fixtures/ship";
import type { JiraClient, JiraIssue, JiraTransition, JiraVersion, Permission, SendResult } from "./ports";

const ISSUE_PATH = /^\/rest\/api\/3\/issue\/([A-Z][A-Z0-9_]*-\d+)(\/transitions|\/comment|\/properties\/([A-Za-z0-9._-]{1,255}))?$/;
const VERSION_PATH = /^\/rest\/api\/3\/version\/(\d+)$/;

export class FakeJira implements JiraClient {
  private issues = new Map<string, JiraIssue>();
  private versions: JiraVersion[];
  private commentsByIssue = new Map<string, Array<{ id: string; body: unknown }>>();
  private nextCommentId = 10000;
  private props = new Map<string, unknown>();
  private tick: number;
  private failures: number[] = [];
  private swallow = 0;
  private afterWrite: Array<() => void> = [];
  /** Test levers for read-back receipts (A-49/A-50). */
  readsThrow = false;
  omitCommentIds = false;
  propertyStatus = 200;
  readonly writes: OpCall[] = [];
  readonly reads: string[] = [];
  /** How many userPermissions calls were made (each is one /mypermissions request on Forge). */
  permissionCalls = 0;

  constructor(opts: { issues?: JiraIssue[]; versions?: JiraVersion[]; permissions?: Record<string, Permission[]>; start?: Date } = {}) {
    for (const i of opts.issues ?? shipIssues()) this.issues.set(i.key, structuredClone(i));
    this.versions = structuredClone(opts.versions ?? SHIP_VERSIONS);
    this.permissions = opts.permissions ?? SHIP_PERMISSIONS;
    this.tick = (opts.start ?? new Date("2026-12-01T08:00:00Z")).getTime();
  }

  private permissions: Record<string, Permission[]>;

  private stamp(): string {
    this.tick += 60_000;
    return new Date(this.tick).toISOString().replace("Z", "+0000");
  }

  private readGuard() {
    if (this.readsThrow) throw new Error("injected read failure");
  }

  async getIssue(key: string) {
    this.readGuard();
    this.reads.push(`issue:${key}`);
    const i = this.issues.get(key);
    return i ? structuredClone(i) : null;
  }

  async searchByFixVersion(projectKey: string, versionName: string) {
    this.reads.push(`search:${projectKey}:${versionName}`);
    return [...this.issues.values()]
      .filter((i) => i.projectKey === projectKey && i.fixVersions.includes(versionName))
      .sort((a, b) => Number(a.key.split("-")[1]) - Number(b.key.split("-")[1]))
      .map((i) => structuredClone(i));
  }

  async listVersions(projectKey: string) {
    this.readGuard();
    return structuredClone(this.versions.filter((v) => v.projectKey === projectKey));
  }

  async getTransitions(issueKey: string): Promise<JiraTransition[]> {
    return this.issues.has(issueKey) ? structuredClone(SHIP_TRANSITIONS) : [];
  }

  async getComment(issueKey: string, commentId: string) {
    this.readGuard();
    this.reads.push(`comment:${issueKey}:${commentId}`);
    // Stored as the request body; Jira's GET returns the ADF document as `body`.
    const c = (this.commentsByIssue.get(issueKey) ?? []).find((x) => x.id === commentId);
    return c ? { id: c.id, body: structuredClone((c.body as { body?: unknown } | null)?.body ?? null) } : null;
  }

  async userPermissions(accountId: string, _scope: { issueKey: string } | { projectKey: string }, perms: readonly Permission[]) {
    this.permissionCalls++;
    const granted = new Set(this.permissions[accountId] ?? []);
    return Object.fromEntries(perms.map((p) => [p, granted.has(p)])) as Record<Permission, boolean>;
  }

  /** Test helpers */
  touch(key: string, change: Partial<JiraIssue> = {}) {
    const i = this.issues.get(key);
    if (!i) throw new Error(`no issue ${key}`);
    Object.assign(i, change, { updated: this.stamp() });
  }
  failNext(times: number, status = 500) {
    for (let k = 0; k < times; k++) this.failures.push(status);
  }
  comments(key: string) {
    return (this.commentsByIssue.get(key) ?? []).map((c) => c.body);
  }
  /** The next `times` approved writes answer 2xx but change nothing (a dropped write). */
  swallowNext(times = 1) {
    this.swallow += times;
  }
  /** Run `fn` right after the next approved write applies (an automation rule or post-function). */
  afterNextWrite(fn: () => void) {
    this.afterWrite.push(fn);
  }
  remove(key: string) {
    this.issues.delete(key);
  }
  property(key: string, prop: string) {
    return this.props.get(`${key}/${prop}`);
  }

  async send(op: OpCall): Promise<SendResult> {
    const failure = this.failures.shift();
    if (failure !== undefined) return { status: failure, body: { errorMessages: ["injected failure"] } };

    const v = VERSION_PATH.exec(op.path);
    if (v) {
      if (op.method !== "PUT") return { status: 405 };
      const version = this.versions.find((x) => x.id === v[1]);
      if (!version) return { status: 404 };
      const body = (op.body ?? {}) as { released?: boolean; releaseDate?: string };
      if (typeof body.released !== "boolean") return { status: 400 };
      if (this.takeSwallow()) return { status: 200, body: structuredClone(version) };
      version.released = body.released;
      if (body.releaseDate) version.releaseDate = body.releaseDate;
      this.writes.push(structuredClone(op));
      this.runAfterWrite();
      return { status: 200, body: structuredClone(version) };
    }

    const m = ISSUE_PATH.exec(op.path);
    if (!m) return { status: 404 };
    const issue = this.issues.get(m[1]!);
    const sub = m[2] ?? "";
    const allowed = sub === "/transitions" || sub === "/comment" ? "POST" : "PUT";
    if (op.method !== allowed) return { status: 405 };
    if (!issue) return { status: 404 };

    if (sub.startsWith("/properties/")) {
      if (this.propertyStatus < 200 || this.propertyStatus >= 300) return { status: this.propertyStatus, body: { errorMessages: ["injected property failure"] } };
      this.props.set(`${issue.key}/${m[3]}`, structuredClone(op.body));
      this.writes.push(structuredClone(op));
      return { status: this.propertyStatus };
    }
    if (this.takeSwallow()) {
      return sub === "/comment" ? { status: 201, body: this.omitCommentIds ? {} : { id: String(this.nextCommentId++) } } : { status: 204 };
    }

    let created: string | undefined;
    if (sub === "/transitions") {
      const id = (op.body as { transition?: { id?: string } })?.transition?.id;
      const t = SHIP_TRANSITIONS.find((x) => x.id === id);
      if (!t) return { status: 400, body: { errorMessages: [`transition ${id} is not valid`] } };
      const category = SHIP_STATUSES[t.toStatus] ?? "indeterminate";
      issue.status = { name: t.toStatus, category };
      issue.resolution = category === "done" ? "Done" : t.toStatus === "Resolved" ? "Fixed" : null;
    } else if (sub === "/comment") {
      created = String(this.nextCommentId++);
      this.commentsByIssue.set(issue.key, [...(this.commentsByIssue.get(issue.key) ?? []), { id: created, body: structuredClone(op.body) }]);
    } else {
      const fields = ((op.body ?? {}) as { fields?: Record<string, unknown> }).fields ?? {};
      for (const [k, val] of Object.entries(fields)) {
        if (k === "assignee") issue.assigneeAccountId = (val as { accountId?: string } | null)?.accountId ?? null;
        else if (k === "priority") issue.priority = (val as { name: string }).name;
        else if (k === "labels") issue.labels = [...(val as string[])];
        else if (k === "fixVersions") issue.fixVersions = (val as Array<{ name: string }>).map((x) => x.name);
        else return { status: 400, body: { errors: { [k]: "field not supported by the fake" } } };
      }
    }
    issue.updated = this.stamp();
    this.writes.push(structuredClone(op));
    this.runAfterWrite();
    if (sub === "/comment") return { status: 201, body: this.omitCommentIds ? {} : { id: created } };
    return { status: 204 };
  }

  private takeSwallow(): boolean {
    if (this.swallow <= 0) return false;
    this.swallow--;
    return true;
  }

  private runAfterWrite() {
    this.afterWrite.shift()?.();
  }
}
