# P11: external MCP client (Claude Code) on the site (2026-11-10, staging 2.15.0 → 2.18.0)

## Setup
1. admin.atlassian.com → the site → Connected apps → Countersign for Jira (Environment: Staging) → Tools →
   "Expose tools to MCP-compatible apps" → Enable tools → Enable. Now "Enabled" (`P11-admin-mcp-tools-enabled.jpg`).
2. `claude mcp add --transport http countersign https://mcp.atlassian.com/forge/cdfdd464-fe01-4dee-9084-e6fa40da2acd`
   (local scope). The owner authenticated with `/mcp` (Atlassian OAuth consent, the developer site).
   `claude mcp list`: "✔ Connected". The address reaches the staging install; tool names carry a `_staging`
   suffix: get-release-readiness_staging, get-proposal-status_staging, propose-transition_staging,
   propose-edit-fields_staging, propose-comment_staging, propose-release-version_staging.

## Checks
| Check | Result |
|---|---|
| Read over MCP | get-release-readiness_staging SHIP 2.4 → 18/20 done, blocker SHIP-14, flagged SHIP-17, not ready (same as Rovo) |
| Write over MCP becomes a proposal | propose-transition_staging SHIP-14 → Done → "Proposed CS-10 ... needs 1 approval from someone other than the requester. Nothing has changed in Jira yet." Queue: CS-10 pending with diff, reason, evidence, hash (`P11-cs10-review.jpg`) |
| Attribution | Bug: CS-10 showed "Rovo agent". Forge's context is identical for Rovo and MCP calls; only Rovo's payload.context carries agentId. Fix 1821355 (tests in handlers.test.ts); 2.18.0: CS-11 (MCP, priority High on SHIP-17) shows "MCP client" (`P11-queue-mcp-client.jpg`) |

CS-10 and CS-11 were left pending (they expire after 24 h).

**Update 2026-12-12 (staging 2.23.0, after adding `app.rovo` with tag `csign`):** server re-added with
`claude mcp add --transport http countersign https://mcp.atlassian.com/forge/<app id>` and authenticated by the
owner (`claude mcp list`: "✔ Connected"). Tool names are unchanged: get-proposal-status_staging,
get-release-readiness_staging, propose-comment_staging, propose-edit-fields_staging,
propose-release-version_staging, propose-transition_staging (no `csign` prefix, no discovery tool). One read
call, get-release-readiness_staging for SHIP 2.4: succeeded, 20 issues, 19 done, 1 flagged (SHIP-17), not ready,
same as Rovo that day. No propose call was made.

**Update 2026-12-13 (production 2.1.0 installed on the developer's site beside staging):** after enabling
"Expose tools to MCP-compatible apps" for the production install (Atlassian Administration → site → Connected
apps → Countersign for Jira, the row without the STG tag → Tools → Enable tools), the same MCP server lists twelve
tools: the six staging ones with `_staging` and the six production ones without a suffix (get-proposal-status,
get-release-readiness, propose-comment, propose-edit-fields, propose-release-version, propose-transition).
One read call on production, get-release-readiness for SHIP 2.4: succeeded (18 of 20 done, blocker SHIP-14,
flagged SHIP-17). A propose call on production, propose-edit-fields (SHIP-12 priority → High): returned proposal CS-1, pending,
1 approval needed from someone other than the requester, nothing changed in Jira; get-proposal-status read it back
as pending, 0 of 1. So the permission check as the signed-in user worked over external MCP on production that day.
The second account then approved CS-1 in the production queue (no Allow-access prompt appeared): Queued, then Done
within about 20 seconds; Jira shows SHIP-12 priority High; Ledger Verify on production: intact, 4 entries.
