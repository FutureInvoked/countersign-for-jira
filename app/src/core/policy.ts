/**
 * Policy: the first gate every proposal passes before a human sees Approve.
 *
 * evaluateStatic() checks the proposal on its own (no history, no people):
 *   unknown_op          only the four operation types exist
 *   tier_blocked        the admin set this operation's tier to "blocked"
 *   no_targets / unexpected_targets / duplicate_target / cap_issues
 *   invalid_issue_key   keys must look like PROJ-123 (blocks path tricks early)
 *   scope               project in scope, and every issue in the proposal's project
 *   protected_field / field_not_allowed
 *   status_not_allowed  target status must be on the allowlist (case-insensitive)
 *   missing_version / empty_comment / comment_too_long
 *   freeze              release, or transition to a done status, inside a freeze window [start, end)
 *
 * The tier comes from the policy (defaults below); any violation makes the tier "blocked".
 * History-based rules (rate cap, duplicate intent, separation of duties, expiry) are in F4b.
 * Ported from reference/paypal-cashdesk/policy.py. Pure: no @forge imports.
 */

export const OP_TYPES = ["transition", "edit_field", "comment", "release_version"] as const;
export type OpType = (typeof OP_TYPES)[number];

/** Words people and agents read for each operation (Q4: never the internal names). */
export const OP_WORDS: Record<OpType, { one: string; many: string }> = {
  transition: { one: "status change", many: "status changes" },
  edit_field: { one: "field edit", many: "field edits" },
  comment: { one: "comment", many: "comments" },
  release_version: { one: "release", many: "releases" },
};

export const TIERS = ["auto", "one", "two", "blocked"] as const;
export type Tier = (typeof TIERS)[number];

/** Fields that can never be edited through Countersign, whatever the admin configures. */
export const ALWAYS_PROTECTED_FIELDS = ["reporter", "security", "creator", "project", "issuetype"] as const;

export interface FreezeWindow {
  label: string;
  /** ISO 8601 with an explicit offset or Z, e.g. 2026-12-18T18:00:00+01:00 */
  start: string;
  end: string;
}

export interface PolicyConfig {
  version: number;
  tiers: Record<OpType, Tier>;
  maxIssuesPerProposal: number;
  /** "*" = any project; otherwise the project keys Countersign may touch. */
  projectsInScope: "*" | string[];
  editableFields: string[];
  allowedTargetStatuses: string[];
  /** Statuses that count as "done" for the freeze rule. */
  doneStatuses: string[];
  freezeWindows: FreezeWindow[];
  maxCommentLength: number;
  /** Rate cap per requester and channel, rolling hour (the key keeps its old name so stored policies still load; F-06). */
  maxExecutedPerAgentPerHour: number;
  /** Pending proposals expire after this many hours. */
  ttlHours: number;
  /** Tiers whose proposals must cite known evidence IDs (A-18). */
  requireCitationsFor: Tier[];
}

export const DEFAULT_POLICY: PolicyConfig = Object.freeze({
  version: 1,
  tiers: { comment: "auto", transition: "one", edit_field: "one", release_version: "two" },
  maxIssuesPerProposal: 25,
  projectsInScope: "*",
  editableFields: ["assignee", "priority", "labels", "fixVersions"],
  allowedTargetStatuses: ["To Do", "In Progress", "In Review", "Done", "Closed", "Resolved"],
  doneStatuses: ["Done", "Closed", "Resolved"],
  freezeWindows: [],
  maxCommentLength: 5000,
  maxExecutedPerAgentPerHour: 20,
  ttlHours: 24,
  requireCitationsFor: [],
}) as PolicyConfig;

export interface PolicyDraft {
  opType: OpType;
  projectKey: string;
  issueKeys: string[];
  targetStatus?: string | undefined;
  field?: string | undefined;
  value?: unknown;
  versionName?: string | undefined;
  commentBody?: string | undefined;
}

export interface Violation {
  code: string;
  message: string;
}

export interface Decision {
  tier: Tier;
  allowed: boolean;
  violations: Violation[];
  readonly codes: string[];
}

export class PolicyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyConfigError";
  }
}

export const ISSUE_KEY_RE = /^([A-Z][A-Z0-9_]{0,9})-([1-9]\d{0,8})$/;
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{0,9}$/;
const ISO_WITH_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const MIN_TIER: Partial<Record<OpType, Tier>> = { release_version: "one" };
export const TIER_RANK: Record<Tier, number> = { auto: 0, one: 1, two: 2, blocked: 3 };

export function isOpType(x: unknown): x is OpType {
  return typeof x === "string" && (OP_TYPES as readonly string[]).includes(x);
}

export function decision(tier: Tier, violations: Violation[]): Decision {
  const t: Tier = violations.length ? "blocked" : tier;
  return {
    tier: t,
    allowed: t !== "blocked",
    violations,
    get codes() {
      return violations.map((v) => v.code);
    },
  };
}

/**
 * F-16: a propose call makes ~3 Jira calls per issue, 5 at a time, inside a 55 s action, so 100 issues is
 * the most one proposal may cover.
 */
export const MAX_ISSUES_PER_PROPOSAL = 100;
const MAX_LIST_ITEMS = 100;
const MAX_NAME_LENGTH = 255;
/** The settings a policy has; anything else in a change is refused (F-16). */
export const POLICY_KEYS: ReadonlySet<string> = new Set(Object.keys(DEFAULT_POLICY));

const isNameList = (x: unknown): x is string[] =>
  Array.isArray(x) && x.length <= MAX_LIST_ITEMS && x.every((s) => typeof s === "string" && s.trim() !== "" && s.length <= MAX_NAME_LENGTH);

/** Defaults overlaid with admin overrides; throws PolicyConfigError on anything unsafe or malformed. */
export function mergePolicy(overrides: Partial<Omit<PolicyConfig, "tiers">> & { tiers?: Partial<Record<OpType, Tier>> } = {}): PolicyConfig {
  const unknown = Object.keys(overrides ?? {}).filter((k) => !POLICY_KEYS.has(k));
  if (unknown.length) throw new PolicyConfigError(`unknown policy setting${unknown.length > 1 ? "s" : ""} ${unknown.slice(0, 5).map((k) => JSON.stringify(k)).join(", ")}`);
  const tiers = { ...DEFAULT_POLICY.tiers };
  for (const [op, tier] of Object.entries(overrides.tiers ?? {})) {
    if (!isOpType(op)) throw new PolicyConfigError(`unknown operation type ${JSON.stringify(op)}`);
    if (!(TIERS as readonly string[]).includes(tier as string)) throw new PolicyConfigError(`unknown tier ${JSON.stringify(tier)} for ${op}`);
    const min = MIN_TIER[op];
    if (min && TIER_RANK[tier as Tier] < TIER_RANK[min]) throw new PolicyConfigError(`${op} needs at least tier "${min}"`);
    tiers[op] = tier as Tier;
  }
  const p: PolicyConfig = { ...DEFAULT_POLICY, ...overrides, tiers };
  if (!Number.isInteger(p.maxIssuesPerProposal) || p.maxIssuesPerProposal < 1 || p.maxIssuesPerProposal > MAX_ISSUES_PER_PROPOSAL) {
    throw new PolicyConfigError(`maxIssuesPerProposal must be an integer from 1 to ${MAX_ISSUES_PER_PROPOSAL}`);
  }
  if (p.projectsInScope !== "*") {
    if (!Array.isArray(p.projectsInScope) || p.projectsInScope.length > MAX_LIST_ITEMS || p.projectsInScope.some((k) => typeof k !== "string" || !PROJECT_KEY_RE.test(k))) {
      throw new PolicyConfigError('projectsInScope must be "*" or a list of project keys');
    }
  }
  for (const k of ["editableFields", "allowedTargetStatuses", "doneStatuses"] as const) {
    if (!isNameList(p[k])) throw new PolicyConfigError(`${k} must be a list of at most ${MAX_LIST_ITEMS} non-empty names of at most ${MAX_NAME_LENGTH} characters`);
  }
  if (!Array.isArray(p.freezeWindows) || p.freezeWindows.length > MAX_LIST_ITEMS) throw new PolicyConfigError(`freezeWindows must be a list of at most ${MAX_LIST_ITEMS} windows`);
  for (const w of p.freezeWindows) {
    if (!w || typeof w.label !== "string" || !ISO_WITH_OFFSET_RE.test(w.start ?? "") || !ISO_WITH_OFFSET_RE.test(w.end ?? "")) {
      throw new PolicyConfigError("freeze windows need a label and ISO start/end with an offset (Z or +hh:mm)");
    }
    const s = Date.parse(w.start);
    const e = Date.parse(w.end);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) throw new PolicyConfigError(`freeze window "${w.label}" ends before it starts`);
  }
  if (!Number.isInteger(p.maxCommentLength) || p.maxCommentLength < 1) throw new PolicyConfigError("maxCommentLength must be a positive integer");
  if (!Number.isInteger(p.maxExecutedPerAgentPerHour) || p.maxExecutedPerAgentPerHour < 1 || p.maxExecutedPerAgentPerHour > 1000) {
    throw new PolicyConfigError("maxExecutedPerAgentPerHour must be an integer from 1 to 1000");
  }
  if (typeof p.ttlHours !== "number" || !(p.ttlHours > 0) || p.ttlHours > 24 * 30) throw new PolicyConfigError("ttlHours must be more than 0 and at most 720");
  if (!Array.isArray(p.requireCitationsFor) || p.requireCitationsFor.some((t) => !(TIERS as readonly string[]).includes(t))) {
    throw new PolicyConfigError("requireCitationsFor must list tiers");
  }
  if (!Number.isInteger(p.version) || p.version < 1) throw new PolicyConfigError("version must be a positive integer");
  return p;
}

/** What a malformed stored allow-list becomes on read: nothing allowed (fail closed). */
const FAIL_CLOSED: Partial<Record<keyof PolicyConfig, unknown>> = { projectsInScope: [], editableFields: [], allowedTargetStatuses: [] };

const validAlone = (key: string, value: unknown): boolean => {
  try {
    mergePolicy({ [key]: value } as never);
    return true;
  } catch {
    return false;
  }
};

/** Upper bounds that are tighter now than when older policies were saved (maxIssuesPerProposal was 500). */
const NUMBER_MAX: Partial<Record<keyof PolicyConfig, number>> = { maxIssuesPerProposal: MAX_ISSUES_PER_PROPOSAL, maxExecutedPerAgentPerHour: 1000, ttlHours: 24 * 30 };

/** A list that is only too long (every item valid): saved before the length limit existed, so it is kept. */
const validLongList = (key: string, v: unknown): boolean => {
  if (!Array.isArray(v) || v.length <= MAX_LIST_ITEMS) return false;
  for (let i = 0; i < v.length; i += MAX_LIST_ITEMS) if (!validAlone(key, v.slice(i, i + MAX_LIST_ITEMS))) return false;
  return true;
};

/**
 * F-16: a policy as read from storage, made safe to evaluate. A valid policy comes back unchanged (minus
 * unknown keys). Review R3: a policy that was valid when it was saved is not rewritten: a number above today's
 * maximum is lowered to that maximum, and a list that is only longer than today's limit is kept as it is.
 * A setting that was never valid is replaced: allow-lists by an empty list, an unknown tier by "blocked",
 * freeze windows by the valid ones, anything else by its default.
 */
export function normalisePolicy(raw: PolicyConfig): PolicyConfig {
  const r = (raw && typeof raw === "object" ? raw : {}) as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = { ...DEFAULT_POLICY };
  for (const key of POLICY_KEYS) {
    if (key === "tiers" || !(key in r)) continue;
    const v = r[key];
    const max = NUMBER_MAX[key as keyof PolicyConfig];
    if (validAlone(key, v)) out[key] = v;
    else if (max !== undefined && typeof v === "number" && v > max && validAlone(key, max)) out[key] = max;
    else if (validLongList(key, v)) out[key] = v;
    else if (key === "freezeWindows") out[key] = Array.isArray(v) ? v.filter((w) => validAlone(key, [w])) : [];
    else out[key] = key in FAIL_CLOSED ? FAIL_CLOSED[key as keyof PolicyConfig] : DEFAULT_POLICY[key as keyof PolicyConfig];
  }
  const tiersIn = (r.tiers && typeof r.tiers === "object" ? r.tiers : {}) as Record<string, unknown>;
  out.tiers = Object.fromEntries(OP_TYPES.map((op) => [op, !(op in tiersIn) ? DEFAULT_POLICY.tiers[op] : validAlone("tiers", { [op]: tiersIn[op] }) ? tiersIn[op] : "blocked"]));
  return out as unknown as PolicyConfig;
}

const lc = (s: string) => s.trim().toLowerCase();

export function activeFreeze(p: PolicyConfig, now: Date): FreezeWindow | undefined {
  const t = now.getTime();
  return p.freezeWindows.find((w) => Date.parse(w.start) <= t && t < Date.parse(w.end));
}

export function evaluateStatic(d: PolicyDraft, stored: PolicyConfig, now: Date): Decision {
  const p = normalisePolicy(stored);
  const v: Violation[] = [];
  const bad = (code: string, message: string) => v.push({ code, message });

  if (!isOpType(d.opType)) {
    bad("unknown_op", `operation ${JSON.stringify(d.opType)} is not one Countersign can run`);
    return decision("blocked", v);
  }
  const tier = p.tiers[d.opType];
  if (tier === "blocked") bad("tier_blocked", `${OP_WORDS[d.opType].many} are turned off in the policy`);

  // project scope
  if (!PROJECT_KEY_RE.test(d.projectKey ?? "")) bad("scope", `project key ${JSON.stringify(d.projectKey)} is not valid`);
  else if (p.projectsInScope !== "*" && !p.projectsInScope.includes(d.projectKey)) {
    bad("scope", `project ${d.projectKey} is not in Countersign's scope`);
  }

  // targets
  const keys = d.issueKeys ?? [];
  if (d.opType === "release_version") {
    if (keys.length) bad("unexpected_targets", "a release takes a version, not issues");
    if (!d.versionName || !d.versionName.trim()) bad("missing_version", "a release needs a version name");
  } else {
    if (!keys.length) bad("no_targets", `a ${OP_WORDS[d.opType].one} needs at least one issue`);
    const max = d.opType === "comment" ? 1 : p.maxIssuesPerProposal;
    if (keys.length > max) bad("cap_issues", `${keys.length} issues; a ${OP_WORDS[d.opType].one} can cover at most ${max} per proposal`);
    if (new Set(keys).size !== keys.length) bad("duplicate_target", "the same issue is listed more than once");
    const invalid = keys.filter((k) => !ISSUE_KEY_RE.test(k));
    if (invalid.length) bad("invalid_issue_key", `not issue keys: ${invalid.slice(0, 5).map((k) => JSON.stringify(k)).join(", ")}`);
    const foreign = keys.filter((k) => ISSUE_KEY_RE.test(k) && k.split("-")[0] !== d.projectKey);
    if (foreign.length) bad("scope", `issues outside project ${d.projectKey}: ${foreign.slice(0, 5).join(", ")}`);
  }

  // per-operation checks
  if (d.opType === "edit_field") {
    const f = (d.field ?? "").trim();
    if ((ALWAYS_PROTECTED_FIELDS as readonly string[]).includes(f.toLowerCase())) bad("protected_field", `${f} can never be changed by an agent`);
    else if (!p.editableFields.includes(f)) bad("field_not_allowed", `${JSON.stringify(f)} is not on the editable-field list`);
  }
  if (d.opType === "transition") {
    const target = d.targetStatus ? lc(d.targetStatus) : "";
    if (!target || !p.allowedTargetStatuses.some((s) => lc(s) === target)) {
      bad("status_not_allowed", `target status ${JSON.stringify(d.targetStatus ?? "")} is not on the allowlist`);
    }
  }
  if (d.opType === "comment") {
    const body = d.commentBody ?? "";
    if (!body.trim()) bad("empty_comment", "the comment is empty");
    else if (body.length > p.maxCommentLength) bad("comment_too_long", `the comment is longer than ${p.maxCommentLength} characters`);
  }

  // freeze
  const freezes =
    d.opType === "release_version" ||
    (d.opType === "transition" && !!d.targetStatus && p.doneStatuses.some((s) => lc(s) === lc(d.targetStatus!)));
  if (freezes) {
    const w = activeFreeze(p, now);
    if (w) bad("freeze", `"${w.label}" is in effect until ${w.end}: releases and moves to done are paused`);
  }

  return decision(tier, v);
}
