/** Q4 copy pass: what people and agents read never shows internal names, and refusals always say Jira is untouched. */
import { describe, expect, it } from "vitest";
import { FakeJira } from "../../src/adapters/fake-jira";
import { InMemoryRepo } from "../../src/adapters/in-memory-repo";
import { makeHandlers } from "../../src/app/handlers";
import { Countersign } from "../../src/app/service";
import { DEFAULT_POLICY, evaluateStatic, type PolicyDraft } from "../../src/core/policy";
import { SHIP_USERS } from "../../src/fixtures/ship";

const INTERNAL = /\b(edit_field|release_version|TRANSITION_ISSUES|EDIT_ISSUES|ASSIGN_ISSUES|ADD_COMMENTS|ADMINISTER_PROJECTS|BROWSE_PROJECTS)\b/;
const as = (u: { accountId: string }) => ({ principal: { accountId: u.accountId } });
const NOW = new Date("2026-12-01T12:00:00Z");

function setup() {
  const repo = new InMemoryRepo();
  let t = NOW.getTime();
  const svc = new Countersign({ jira: new FakeJira(), repo, now: () => new Date((t += 1000)), enqueue: async () => {} });
  return { h: makeHandlers(() => svc), repo };
}

describe("policy messages use plain words", () => {
  it.each<PolicyDraft>([
    { opType: "edit_field", projectKey: "SHIP", issueKeys: [], field: "priority", value: "High" },
    { opType: "edit_field", projectKey: "SHIP", issueKeys: Array.from({ length: 30 }, (_, i) => `SHIP-${i + 1}`), field: "priority", value: "High" },
    { opType: "release_version", projectKey: "SHIP", issueKeys: ["SHIP-1"] },
    { opType: "release_version", projectKey: "SHIP", issueKeys: [] },
  ])("%#: no internal operation names", (d) => {
    const r = evaluateStatic(d, DEFAULT_POLICY, NOW);
    expect(r.violations.length).toBeGreaterThan(0);
    for (const v of r.violations) expect(v.message).not.toMatch(INTERNAL);
  });

  it("a turned-off operation names it in words", () => {
    const r = evaluateStatic({ opType: "edit_field", projectKey: "SHIP", issueKeys: ["SHIP-1"], field: "priority", value: "High" }, { ...DEFAULT_POLICY, tiers: { ...DEFAULT_POLICY.tiers, edit_field: "blocked" } }, NOW);
    expect(r.violations.find((v) => v.code === "tier_blocked")!.message).toBe("field edits are turned off in the policy");
  });
});

describe("agent replies", () => {
  it("a missing permission is named in words", async () => {
    const { h } = setup();
    const r = await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(SHIP_USERS.viewer));
    expect(r.message).not.toMatch(INTERNAL);
    expect(r.message).toMatch(/permission to transition issues on SHIP-3/);
  });

  it("every refusal ends with the same safety sentence", async () => {
    const { h } = setup();
    const replies = [
      await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(SHIP_USERS.viewer)),
      await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Nowhere" }, as(SHIP_USERS.mira)),
      await h.actions.proposeTransition({ issueKeys: Array.from({ length: 30 }, (_, i) => `SHIP-${i + 1}`).join(","), toStatus: "Done" }, as(SHIP_USERS.mira)),
    ];
    await h.resolvers.setKillSwitch!({ payload: { on: true }, context: { accountId: SHIP_USERS.alex.accountId } });
    replies.push(await h.actions.proposeTransition({ issueKeys: "SHIP-3", toStatus: "Done" }, as(SHIP_USERS.mira)));
    for (const r of replies) {
      expect(r.message).toMatch(/Nothing changed in Jira\.$/);
      expect(r.message).not.toMatch(INTERNAL);
    }
  });

  it("a successful proposal names the kind of change in words", async () => {
    const { h } = setup();
    const r = await h.actions.proposeEditFields({ issueKeys: "SHIP-14", field: "priority", value: "High" }, as(SHIP_USERS.mira));
    expect(r.message).toMatch(/\(field edit on SHIP-14\)/);
    expect(r.message).not.toMatch(INTERNAL);
  });
});
