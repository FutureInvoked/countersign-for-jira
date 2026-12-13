/** Product identity, shared by the core and the UI. Pure: no @forge imports in src/core. */
export const PRODUCT = {
  name: "Countersign for Jira",
  tagline: "Let AI agents act in Jira, but only with a human countersignature.",
  ledgerGenesis: "0".repeat(64),
} as const;
