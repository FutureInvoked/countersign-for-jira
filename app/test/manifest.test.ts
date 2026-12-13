import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { checkManifest } from "../scripts/check-manifest";

const APP = join(__dirname, "..");
const text = readFileSync(join(APP, "manifest.yml"), "utf8");
const mutate = (fn: (m: Record<string, any>) => void) => {
  const m = parse(text);
  fn(m);
  return stringify(m);
};

describe("A-29 manifest", () => {
  it("passes every static check", () => {
    expect(checkManifest(text)).toEqual([]);
  });

  it("declares no egress: external, remotes, endpoint actions and connect modules all fail", () => {
    expect(checkManifest(mutate((m) => { m.permissions.external = { fetch: { backend: ["api.example.com"] } }; }))).toContainEqual(expect.stringMatching(/permissions.external/));
    expect(checkManifest(mutate((m) => { m.remotes = [{ key: "r", baseUrl: "https://x.example.com" }]; }))).toContainEqual(expect.stringMatching(/remotes/));
    expect(checkManifest(mutate((m) => { m.modules.action[0].endpoint = "e"; }))).toContainEqual(expect.stringMatching(/endpoint/));
    expect(checkManifest(mutate((m) => { m.connectModules = {}; }))).toContainEqual(expect.stringMatching(/connectModules/));
  });

  it("scopes are exactly the least-privilege set", () => {
    expect(checkManifest(mutate((m) => { m.permissions.scopes.push("write:confluence-content"); }))).toContainEqual(expect.stringMatching(/not on the allowed list/));
    expect(checkManifest(mutate((m) => { m.permissions.scopes = m.permissions.scopes.filter((s: string) => s !== "write:jira-work"); }))).toContainEqual(expect.stringMatching(/write:jira-work is missing/));
  });

  it("read actions are GET, propose actions are CREATE, and no action takes identity as an input", () => {
    expect(checkManifest(mutate((m) => { m.modules.action.find((a: any) => a.key === "propose-transition").actionVerb = "GET"; }))).toContainEqual(expect.stringMatching(/propose-transition should be CREATE/));
    expect(checkManifest(mutate((m) => { m.modules.action[0].inputs.accountId = { title: "x", type: "string", description: "y", required: false }; }))).toContainEqual(expect.stringMatching(/identity/));
  });

  it("skill, MCP and agent only reference declared things", () => {
    expect(checkManifest(mutate((m) => { m.modules["rovo:mcp"][0].tools.push("delete-everything"); }))).toContainEqual(expect.stringMatching(/unknown action delete-everything/));
    expect(checkManifest(mutate((m) => { m.modules["rovo:skill"][0].dependencies.tools.push("nope"); }))).toContainEqual(expect.stringMatching(/unknown action nope/));
    expect(checkManifest(mutate((m) => { m.modules["rovo:agent"][0].skills.push("ghost"); }))).toContainEqual(expect.stringMatching(/unknown skill ghost/));
  });

  it("uses jira:globalPage (GA), not the Preview global:fullPage, and UI Kit everywhere", () => {
    const m = parse(text);
    expect(m.modules["global:fullPage"]).toBeUndefined();
    expect(checkManifest(mutate((x) => { x.modules["jira:issuePanel"][0].render = undefined; }))).toContainEqual(expect.stringMatching(/UI Kit/));
  });

  it("module keys are unique across all module types (forge lint rule)", () => {
    expect(checkManifest(mutate((m) => { m.modules.scheduledTrigger[0].key = "housekeeping"; }))).toContainEqual(expect.stringMatching(/duplicate module key 'housekeeping'/));
  });

  it("every action, consumer and trigger points at a declared function", () => {
    expect(checkManifest(mutate((m) => { m.modules.consumer[0].function = "missing"; }))).toContainEqual(expect.stringMatching(/consumer .* undeclared function/));
  });
  it("app.rovo metadata is present and within Forge's limits (required from 5 Jan 2027 for rovo:skill / rovo:mcp)", () => {
    const m = parse(text);
    expect(m.app.rovo.tag).toMatch(/^[a-z0-9]{1,8}$/);
    expect(m.app.rovo.description.length).toBeLessThanOrEqual(100);
    expect(m.app.rovo.keywords.join("").length).toBeLessThanOrEqual(50);
    expect(checkManifest(mutate((x) => { delete x.app.rovo; }))).toContainEqual(expect.stringMatching(/app\.rovo is required/));
    expect(checkManifest(mutate((x) => { x.app.rovo.tag = "countersign"; }))).toContainEqual(expect.stringMatching(/app\.rovo\.tag/));
    expect(checkManifest(mutate((x) => { x.app.rovo.description = "x".repeat(101); }))).toContainEqual(expect.stringMatching(/app\.rovo\.description/));
    expect(checkManifest(mutate((x) => { x.app.rovo.keywords = ["a".repeat(30), "b".repeat(21)]; }))).toContainEqual(expect.stringMatching(/app\.rovo\.keywords/));
    expect(checkManifest(mutate((x) => { x.app.rovo.keywords = []; }))).toContainEqual(expect.stringMatching(/app\.rovo\.keywords/));
    expect(checkManifest(mutate((x) => { x.modules["rovo:skill"][0].key = "s".repeat(56); x.modules["rovo:agent"][0].skills = ["s".repeat(56)]; }))).toContainEqual(expect.stringMatching(/over 55 chars/));
  });
});
