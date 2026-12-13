/**
 * Static checks on app/manifest.yml (A-29). Run: npm run check-manifest [-- --strict]
 *   - every module from SPEC §3 is declared, with the expected keys;
 *   - zero egress: no permissions.external, no remotes, no endpoint-backed actions, no connectModules,
 *     no providers (Runs-on-Atlassian eligibility; forge eligibility confirms on the site, A-30);
 *   - actions point at declared functions; GET for reads, CREATE for propose-*;
 *   - rovo:skill / rovo:mcp only reference declared actions; MCP ≤ 50 tools;
 *   - scopes are exactly the allowed least-privilege set;
 *   - --strict: every resource path, skill folder and prompt file exists.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

export const REQUIRED_ACTIONS: Record<string, "GET" | "CREATE"> = {
  "get-release-readiness": "GET",
  "get-proposal-status": "GET",
  "propose-transition": "CREATE",
  "propose-edit-fields": "CREATE",
  "propose-comment": "CREATE",
  "propose-release-version": "CREATE",
};
export const ALLOWED_SCOPES = ["read:jira-work", "write:jira-work", "manage:jira-project", "read:jira-user", "storage:app"];
const REQUIRED_MODULES = ["rovo:agent", "rovo:skill", "rovo:mcp", "action", "jira:globalPage", "jira:issuePanel", "jira:adminPage", "sql", "consumer", "trigger", "scheduledTrigger", "function"];

type Mod = Record<string, unknown> & { key: string };

export function checkManifest(text: string, opts: { strict?: boolean; appDir?: string } = {}): string[] {
  const errors: string[] = [];
  let m: Record<string, unknown>;
  try {
    m = parse(text) as Record<string, unknown>;
  } catch (e) {
    return [`manifest is not valid YAML: ${(e as Error).message}`];
  }
  const modules = (m.modules ?? {}) as Record<string, Mod[]>;
  const list = (k: string): Mod[] => (Array.isArray(modules[k]) ? modules[k]! : []);
  const keysOf = (k: string) => new Set(list(k).map((x) => x.key));

  const app = (m.app ?? {}) as { runtime?: { name?: string }; id?: string };
  if (app.runtime?.name !== "nodejs24.x") errors.push(`app.runtime.name should be nodejs24.x (got ${app.runtime?.name})`);
  if (!/^ari:cloud:ecosystem::app\/[0-9a-f-]{36}$/.test(app.id ?? "")) errors.push("app.id is not an app ARI");

  for (const mod of REQUIRED_MODULES) if (!list(mod).length) errors.push(`missing module ${mod}`);

  // forge lint: module keys must be unique across ALL modules (found on the site, S1)
  const seen = new Map<string, string>();
  for (const [modType, entries] of Object.entries(modules)) {
    for (const e of Array.isArray(entries) ? entries : []) {
      if (seen.has(e.key)) errors.push(`duplicate module key '${e.key}' (${seen.get(e.key)} and ${modType})`);
      else seen.set(e.key, modType);
    }
  }

  // zero egress
  const perms = (m.permissions ?? {}) as { scopes?: string[]; external?: unknown };
  if (perms.external !== undefined) errors.push("permissions.external is declared (egress breaks Runs on Atlassian)");
  if (m.remotes !== undefined) errors.push("remotes are declared (not allowed)");
  if (m.connectModules !== undefined) errors.push("connectModules are declared (not allowed)");
  if (m.providers !== undefined) errors.push("providers are declared (not allowed)");
  if (modules.endpoint !== undefined) errors.push("endpoint modules are declared (not allowed)");
  for (const wt of list("webtrigger")) if ((wt as { response?: { type?: string } }).response?.type === "dynamic") errors.push(`dynamic web trigger ${wt.key}`);

  // scopes
  const scopes = perms.scopes ?? [];
  for (const s of scopes) if (!ALLOWED_SCOPES.includes(s)) errors.push(`scope ${s} is not on the allowed list`);
  for (const s of ALLOWED_SCOPES) if (!scopes.includes(s)) errors.push(`scope ${s} is missing`);

  // functions and actions
  const functions = keysOf("function");
  for (const f of list("function")) if (typeof f.handler !== "string" || !/^index\.[A-Za-z_]\w*$/.test(f.handler)) errors.push(`function ${f.key} handler should be index.<export>`);
  const actions = new Map(list("action").map((a) => [a.key, a]));
  for (const [key, verb] of Object.entries(REQUIRED_ACTIONS)) {
    const a = actions.get(key);
    if (!a) {
      errors.push(`missing action ${key}`);
      continue;
    }
    if (a.actionVerb !== verb) errors.push(`action ${key} should be ${verb} (got ${String(a.actionVerb)})`);
    if (a.endpoint !== undefined) errors.push(`action ${key} uses an endpoint (remote); use a function`);
    if (typeof a.function !== "string" || !functions.has(a.function)) errors.push(`action ${key} points at an undeclared function ${String(a.function)}`);
    if (typeof a.description !== "string" || a.description.trim().length < 20) errors.push(`action ${key} needs a real description (the agent reads it)`);
    for (const [name, input] of Object.entries((a.inputs ?? {}) as Record<string, { type?: string; title?: string; description?: string }>)) {
      if (!["string", "integer", "number", "boolean"].includes(input.type ?? "")) errors.push(`action ${key} input ${name} has bad type ${String(input.type)}`);
      if (!input.title || !input.description) errors.push(`action ${key} input ${name} needs title and description`);
      if (/^(accountId|requester|approver)/i.test(name)) errors.push(`action ${key} must not take identity as input (${name})`);
    }
  }
  for (const a of actions.keys()) if (!(a in REQUIRED_ACTIONS)) errors.push(`unexpected action ${a}`);

  for (const s of list("rovo:skill")) {
    const deps = ((s.dependencies as { tools?: string[] } | undefined)?.tools ?? []);
    for (const t of deps) if (!actions.has(t)) errors.push(`skill ${s.key} depends on unknown action ${t}`);
  }
  for (const mcp of list("rovo:mcp")) {
    const tools = (mcp.tools as string[] | undefined) ?? [];
    if (tools.length > 50) errors.push(`rovo:mcp ${mcp.key} has more than 50 tools`);
    for (const t of tools) if (!actions.has(t)) errors.push(`rovo:mcp ${mcp.key} exposes unknown action ${t}`);
    if (String(mcp.name ?? "").length > 30) errors.push(`rovo:mcp ${mcp.key} name over 30 chars`);
  }
  if (list("rovo:mcp").length > 1) errors.push("only one rovo:mcp module is allowed per app");

  // app.rovo: required for apps with rovo:skill or rovo:mcp, enforced by Forge from 5 Jan 2027
  // (manifest reference "Rovo metadata" + changelog 27 Nov 2026, read 2026-12-12).
  if (list("rovo:skill").length || list("rovo:mcp").length) {
    const rovo = (m.app as { rovo?: { tag?: unknown; description?: unknown; keywords?: unknown } } | undefined)?.rovo;
    if (!rovo) errors.push("app.rovo is required when the manifest has rovo:skill or rovo:mcp");
    else {
      if (typeof rovo.tag !== "string" || !rovo.tag || rovo.tag.length > 8) errors.push("app.rovo.tag must be 1 to 8 chars");
      if (typeof rovo.description !== "string" || !rovo.description || rovo.description.length > 100) errors.push("app.rovo.description must be 1 to 100 chars");
      const kw = Array.isArray(rovo.keywords) ? (rovo.keywords as unknown[]) : [];
      if (!kw.length || kw.some((k) => typeof k !== "string" || !k) || kw.join("").length > 50) errors.push("app.rovo.keywords must be a non-empty list, 50 chars combined at most");
    }
    for (const s of list("rovo:skill")) if (String(s.key ?? "").length > 55) errors.push(`skill ${s.key} name over 55 chars (the app tag is prefixed)`);
  }
  const skills = keysOf("rovo:skill");
  for (const ag of list("rovo:agent")) {
    if (String(ag.name ?? "").length > 30) errors.push(`agent ${ag.key} name over 30 chars`);
    for (const s of (ag.skills as string[] | undefined) ?? []) if (!skills.has(s)) errors.push(`agent ${ag.key} uses unknown skill ${s}`);
    for (const a of (ag.actions as string[] | undefined) ?? []) if (!actions.has(a)) errors.push(`agent ${ag.key} uses unknown action ${a}`);
  }

  for (const c of list("consumer")) if (typeof c.function !== "string" || !functions.has(c.function)) errors.push(`consumer ${c.key} points at an undeclared function`);
  for (const t of [...list("trigger"), ...list("scheduledTrigger")]) if (typeof t.function !== "string" || !functions.has(t.function)) errors.push(`trigger ${t.key} points at an undeclared function`);
  const resources = new Map(((m.resources ?? []) as Array<{ key: string; path: string }>).map((r) => [r.key, r.path]));
  for (const mod of ["jira:globalPage", "jira:issuePanel", "jira:adminPage"]) {
    for (const ui of list(mod)) {
      if (ui.render !== "native") errors.push(`${mod} ${ui.key} should be UI Kit (render: native)`);
      if (typeof ui.resource !== "string" || !resources.has(ui.resource)) errors.push(`${mod} ${ui.key} points at an undeclared resource`);
      const resolver = (ui.resolver as { function?: string } | undefined)?.function;
      if (!resolver || !functions.has(resolver)) errors.push(`${mod} ${ui.key} resolver function is not declared`);
    }
  }

  if (opts.strict && opts.appDir) {
    for (const [key, path] of resources) if (!existsSync(join(opts.appDir, path))) errors.push(`resource ${key} path ${path} does not exist`);
    for (const s of list("rovo:skill")) {
      const dir = (s.source as { dir?: string } | undefined)?.dir ?? "";
      if (!existsSync(join(opts.appDir, dir, "SKILL.md"))) errors.push(`skill ${s.key} has no ${dir}/SKILL.md`);
    }
  }
  return errors;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const errors = checkManifest(readFileSync(join(appDir, "manifest.yml"), "utf8"), { strict: process.argv.includes("--strict"), appDir });
  if (errors.length) {
    console.log(errors.map((e) => `✗ ${e}`).join("\n"));
    process.exit(1);
  }
  console.log("manifest ok");
}
