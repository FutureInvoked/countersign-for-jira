# Production checks on the developer's site (2026-12-13)

Production 2.1.0 installed on the developer's site beside the staging install (`forge install -e production`).

| Check | Result |
|---|---|
| First page load of a fresh install (2.0.0) | Policy tab: "Failed to execute migration with name v002_proposal_idx_created"; "Try again" worked. Fixed in 2.1.0 (first-use migrations retry); not re-tried on brand-new storage |
| Queue, Policy, Ledger tabs | Empty-state queue, default policy (release needs 2 approvers), "Ledger intact, 0 entries" |
| Studio skill name | `/csign-countersign-proposals` (no suffix) |
| MCP tool names | six tools without a suffix, after "Expose tools to MCP-compatible apps" was enabled for the production install |
| Read over MCP | get-release-readiness SHIP 2.4: 18 of 20 done, blocker SHIP-14, flagged SHIP-17 |
| Propose over MCP | propose-edit-fields SHIP-12 priority to High: CS-1, pending, 1 approval needed |
| Approve as a second person | CS-1 approved in the production queue: Queued, then Done; Jira shows SHIP-12 priority High; "Ledger intact, 4 entries" |
| Propose from Rovo | Production Release Steward, "Move SHIP-14 to In Progress.": Rovo's review card, Confirm selected, reply "Proposal ID: CS-2, Status: pending, Approvals needed: 1, Nothing has changed in Jira yet"; production queue shows CS-2 waiting, labelled "Rovo agent" |
| Approve the Rovo proposal as a second person | CS-2 approved in the production queue: Done within about 30 seconds; Jira shows SHIP-14 In Progress; "Ledger intact, 8 entries" |

## Clean second site, 2026-12-15

A new free Jira site was created for this test (one Kanban space, three sample work items, one user).

| Check | Result |
|---|---|
| Installation link, signed in as the site admin | Page shows the app, vendor and permissions; "Get app" lists the new site |
| Install | "Installation successful" after about a minute; `forge install list` shows a second production installation, Up-to-date |
| First load, Queue | Empty state on the first try, no error, no access prompt for the admin |
| First load, Policy | Defaults, policy v1 (release 2 approvers), on the first try: the first-use migration error seen with 2.0.0 did not appear with 2.1.0 (one run) |
| Ledger, Verify | "Ledger intact, 0 entries" |
| Work item | Countersign is in the work item's app actions menu |
| Rovo | Not available on the new site: no Ask Rovo button, the chat address leads to the Rovo product page. Agent, skill and MCP were not tested there |

Not covered on the clean site: a proposal and an approval (needs Rovo or MCP and a second user), the admin page.
The agent picker lists two agents named Release Steward on this site (staging and production); they are not distinguishable by name.
