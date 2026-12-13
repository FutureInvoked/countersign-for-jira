import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PRODUCT } from "../src/core/meta";
import { handler } from "../src/index";

const SRC_CORE = join(__dirname, "..", "src", "core");

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith(".ts") ? [p] : [];
  });
}

describe("F1 smoke", () => {
  it("exposes product identity and a 64-zero genesis hash", () => {
    expect(PRODUCT.name).toBe("Countersign for Jira");
    expect(PRODUCT.ledgerGenesis).toMatch(/^0{64}$/);
  });

  it("placeholder handler answers", async () => {
    await expect(handler()).resolves.toContain("Countersign");
  });

  it("src/core stays pure: no @forge imports", () => {
    for (const f of tsFiles(SRC_CORE)) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(/from\s+["']@forge\//);
    }
  });

  it("manifest declares no external egress (A-29 guard, early form)", () => {
    const manifest = readFileSync(join(__dirname, "..", "manifest.yml"), "utf8");
    expect(manifest).not.toMatch(/^\s*external\s*:/m);
    expect(manifest).not.toMatch(/^\s*remotes\s*:/m);
  });
});
