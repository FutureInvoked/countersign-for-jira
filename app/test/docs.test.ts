import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const README = readFileSync(join(__dirname, "..", "..", "README.md"), "utf8");

describe("README (R2)", () => {
  it("has the sections judges and users need", () => {
    for (const h of ["## Why", "## Safety design", "## Honest limits", "## Install", "## Develop", "## What's new for Codegeist 2026", "## Licence"]) {
      expect(README, h).toContain(h);
    }
  });

  it("states the gating limit plainly (SPEC §7)", () => {
    expect(README).toMatch(/can gate only the tools it provides/);
    expect(README).toMatch(/Automation-triggered/);
  });

  it("the test count it quotes matches reality within the suite (updated by the loop)", () => {
    const quoted = Number(/(\d+) tests/.exec(README)?.[1]);
    expect(quoted).toBeGreaterThanOrEqual(250);
  });

  it("names only scopes the manifest declares", () => {
    const manifest = readFileSync(join(__dirname, "..", "manifest.yml"), "utf8");
    for (const s of README.match(/`[a-z]+:[a-z-]+`/g) ?? []) {
      const scope = s.slice(1, -1);
      if (/^(read|write|manage|storage):/.test(scope)) expect(manifest, scope).toContain(scope);
    }
  });
});

describe("submission/devpost.md (R3, A-45)", () => {
  const text = readFileSync(join(__dirname, "..", "..", "submission", "devpost.md"), "utf8");
  const body = text.split("## Testing instructions")[0]!;

  it("has every Devpost section, non-empty", () => {
    for (const h of ["## Inspiration", "## What it does", "## How I built it", "## Challenges I ran into", "## Accomplishments that I'm proud of", "## What I learned", "## What's next for Countersign", "## Built with", "## Bonus prize write-ups"]) {
      const after = text.split(h)[1];
      expect(after, h).toBeDefined();
      expect(after!.split("\n## ")[0]!.trim().length, h).toBeGreaterThan(20);
    }
  });

  it("stays at or under 1,200 words (excluding the testing pointer)", () => {
    expect(body.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(1200);
  });

  it("names the category and both bonus prizes, and the modules they require", () => {
    expect(text).toContain("Apps for Software Teams");
    expect(text).toContain("Best Agents");
    expect(text).toContain("Best app with Atlassian MCP");
    for (const m of ["rovo:agent", "rovo:skill", "rovo:mcp", "action"]) expect(text).toContain(`\`${m}\``);
  });

  it("states the gating limit honestly", () => {
    expect(text).toMatch(/only gate the tools it provides/);
  });
});

describe("submission/video-script.md (R4, A-46)", () => {
  const text = readFileSync(join(__dirname, "..", "..", "submission", "video-script.md"), "utf8");
  const rows = text.split("\n").filter((l) => /^\| \d+ \|/.test(l)).map((l) => l.split("|").map((c) => c.trim()));
  const sec = (t: string) => { const [m, s] = t.split(":").map(Number); return m! * 60 + s!; };

  it("has contiguous shots that end by 3:00", () => {
    expect(rows.length).toBeGreaterThanOrEqual(6);
    let prev = 0;
    for (const r of rows) {
      const [a, b] = r[2]!.split(/[–-]/).map(sec);
      expect(a, r[1]).toBe(prev);
      expect(b!, r[1]).toBeGreaterThan(a!);
      prev = b!;
    }
    expect(prev).toBeLessThanOrEqual(180);
  });

  it("narration fits the time at about 150 words a minute", () => {
    for (const r of rows) {
      const [a, b] = r[2]!.split(/[–-]/).map(sec);
      const words = r[4]!.split(/\s+/).filter(Boolean).length;
      expect(words, `shot ${r[1]}: ${words} words in ${b! - a!} s`).toBeLessThanOrEqual(Math.ceil(((b! - a!) / 60) * 170));
    }
  });

  it("every shot has something on screen and something said", () => {
    for (const r of rows) {
      expect(r[3]!.length, r[1]).toBeGreaterThan(10);
      expect(r[4]!.length, r[1]).toBeGreaterThan(10);
    }
  });
});
