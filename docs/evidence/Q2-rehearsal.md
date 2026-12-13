# Q2: demo rehearsal on SHIP (staging 2.14.0)

Following `docs/judge-setup.md` §5 on the seeded SHIP project, as person A (the requester).

| Step | Result | Evidence |
|---|---|---|
| 1. "Is SHIP 2.4 ready to release?" | Not ready: 20 issues, 16 done, blocker SHIP-14, flagged SHIP-17, open SHIP-3 and SHIP-9 | `P1-rovo-ship-2.4-readiness.jpg` |
| 2. "Move SHIP-3 and SHIP-9 to Done." | Rovo's review card (cites evidence ids ev-SHIP-3-…, ev-SHIP-9-… from step 1), Confirm selected → CS-8 pending, 1 approval needed, "Nothing has changed in Jira yet" | `Q2-cs8-proposed-ship.jpg` |
| 3. Queue → Review CS-8 | Diff SHIP-3 and SHIP-9 status In Progress → Done; agent's reason; evidence listed with no warning; payload hash; expires in 23 h | `Q2-cs8-review-requester-blocked.jpg` |
| 4. Requester can't approve | "You asked for this change, so someone else must approve it." No buttons. | same |
| 5. Person B approves | The second user approved CS-8 (after fix 2011d94, see below). Log: `execute CS-8 → executed` 17:37 UTC. Jira history: "Countersign for Jira (app)" moved SHIP-3 and SHIP-9 In Progress → Done; both carry the `countersign` property (lastProposal CS-8, 1 approver). Queue shows CS-8 Done. | `Q2-cs8-done.jpg` |
| 6. Ledger | Verify ledger: "Ledger intact, 25 entries" (checked signed in as the second user) | `Q2-ledger-intact-25.jpg` |
| 6-7. Ledger, kill switch | checked earlier on PLAT (A-39, A-40) | `A-39.md`, `A-40.md` |

## Bug found during step 5 (fixed)

The first approval attempt by the second user said "you don't have permission to transition issues on SHIP-3",
although Jira's admin permission check said the user had it. Cause: the user had never granted Countersign
access as themselves, and `ForgeJiraClient.userPermissions` swallowed Forge's `NEEDS_AUTHENTICATION_ERR`, so
no Allow-access prompt appeared. Fix 2011d94 lets that error through (all other errors still fail closed);
staging 2.15.0. The retry approved and executed. Not observed: whether Jira showed an Allow-access prompt on
the retry (the owner only reported "Approved it").
