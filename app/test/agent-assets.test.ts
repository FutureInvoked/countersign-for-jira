import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const APP = join(__dirname, "..");
const manifest = parse(readFileSync(join(APP, "manifest.yml"), "utf8"));
const skillMod = manifest.modules["rovo:skill"][0];
const skillDir = join(APP, skillMod.source.dir);
const skillText = readFileSync(join(skillDir, "SKILL.md"), "utf8");
const fm = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(skillText);
const prompt = readFileSync(join(APP, "agent", "release-steward.md"), "utf8");
const deps: string[] = skillMod.dependencies.tools;

describe("SKILL.md (Agent Skills format, rovo-skill docs read 2026-11-09)", () => {
  it("has YAML frontmatter and a body", () => {
    expect(fm).not.toBeNull();
  });

  const front = fm ? parse(fm[1]!) : {};
  const body = fm ? fm[2]! : "";

  it("name: 1-64 chars, lowercase/digits/single hyphens, matches the folder", () => {
    expect(front.name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(front.name.length).toBeLessThanOrEqual(64);
    expect(skillMod.source.dir.endsWith(`/${front.name}`)).toBe(true);
  });

  it("description: 50-1024 chars", () => {
    expect(front.description.length).toBeGreaterThanOrEqual(50);
    expect(front.description.length).toBeLessThanOrEqual(1024);
  });

  it("allowed-tools is space-separated and includes every dependency tool", () => {
    const allowed = String(front["allowed-tools"]).split(/\s+/);
    for (const t of deps) expect(allowed).toContain(t);
  });

  it("body ≤ 500 lines and explains every tool", () => {
    expect(body.split("\n").length).toBeLessThanOrEqual(500);
    for (const t of deps) expect(body, t).toContain(`\`${t}\``);
  });

  it("states the safety rules an agent must follow", () => {
    expect(body).toMatch(/never (say|claim)/i);
    expect(body).toMatch(/evidence/i);
    expect(body).toMatch(/approv/i);
    expect(body).toMatch(/paused/i);
  });
});

describe("Release Steward prompt", () => {
  it("exists, is focused (< 8000 chars) and names the tools it uses", () => {
    expect(prompt.length).toBeGreaterThan(500);
    expect(prompt.length).toBeLessThan(8000);
    for (const t of ["get-release-readiness", "propose-transition", "propose-release-version", "get-proposal-status"]) expect(prompt).toContain(t);
  });

  it("never lets the agent claim a change happened, and never asks for identity", () => {
    expect(prompt).toMatch(/never (say|claim)/i);
    expect(prompt).not.toMatch(/account ?id of the user|your account id/i);
  });

  it("agent name and conversation starters fit the manifest limits", () => {
    const ag = manifest.modules["rovo:agent"][0];
    expect(ag.name.length).toBeLessThanOrEqual(30);
    expect(ag.prompt).toBe("resource:agent-prompts;release-steward.md");
    expect(ag.conversationStarters.length).toBeGreaterThan(0);
  });
});

describe("P10: lessons from the site (2026-11-10)", () => {
  const body = skillText;
  it("both say an agent can never approve, and where approval happens", () => {
    for (const t of [body, prompt]) {
      expect(t).toMatch(/you (cannot|can't|can never) approve/i);
      expect(t).toMatch(/Countersign queue/);
    }
  });
  it("the skill tells agents that tool names may carry an environment suffix", () => {
    expect(body).toMatch(/suffix/i);
    expect(body).toContain("_staging");
  });
  it("both say a release approver needs project admin rights", () => {
    for (const t of [body, prompt]) expect(t).toMatch(/release[\s\S]{0,120}project admin/i);
  });
  it("the prompt asks before proposing to close issues that are only 'open'", () => {
    expect(prompt).toMatch(/open[\s\S]{0,160}ask/i);
  });
});

describe("No invented proposals (found on the site 2026-12-12: the agent reported a proposal it never created)", () => {
  for (const [name, text] of [["Release Steward prompt", prompt], ["SKILL.md", skillText]] as const) {
    it(`${name}: a proposal exists only when a propose tool returned its id`, () => {
      const flat = text.replace(/\s+/g, " ");
      expect(flat).toMatch(/only (exists|if|when)[^.]*tool[^.]*returned/i);
      expect(flat).toMatch(/never (state|report|give)[^.]*proposal id[^.]*(did not|didn't)/i);
      expect(flat).toMatch(/nothing (was|has been) proposed/i);
      expect(flat).toMatch(/approvals?[^.]*(tool|Countersign) returned/i);
    });
  }
});
