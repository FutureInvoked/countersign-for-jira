/** A-44 support: docs/judge-setup.md names exactly what the manifest ships, so the guide can't drift from the app. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = join(__dirname, "..", "..");
const DOC = join(ROOT, "..", "docs", "judge-setup.md");
const manifest = parse(readFileSync(join(ROOT, "manifest.yml"), "utf8"));

describe("docs/judge-setup.md", () => {
  it("exists", () => expect(existsSync(DOC)).toBe(true));
  const doc = () => readFileSync(DOC, "utf8");

  it("names the agent, the pages and every action as Rovo shows them", () => {
    const m = manifest.modules;
    const names = [
      ...m["rovo:agent"].map((a: { name: string }) => a.name),
      ...m["jira:globalPage"].map((p: { title: string }) => p.title),
      ...m["jira:adminPage"].map((p: { title: string }) => p.title),
      ...m.action.map((a: { name: string }) => a.name),
    ];
    for (const n of names) expect(doc(), n).toContain(n);
  });

  it("lists every permission scope the install screen asks for", () => {
    for (const s of manifest.permissions.scopes) expect(doc(), s).toContain(s);
  });

  it("has the sections A-44 asks for", () => {
    for (const h of ["Install", "Second user", "Rovo", "Seed", "MCP", "Demo", "Known limits"]) expect(doc()).toMatch(new RegExp(`^## .*${h}`, "mi"));
  });

  it("marks what hasn't been followed on a clean site yet", () => {
    expect(doc()).toMatch(/not yet (followed|run|checked) on a clean site/i);
  });
});
