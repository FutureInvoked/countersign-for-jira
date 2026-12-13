# P1: SHIP seeded on the dev site (2026-11-10, staging 2.14.0)

- `npm run seed` (dry run) then `npm run seed -- --apply`: project SHIP, versions 2.4 and 2.5, 40 issues created.
- Jira's default workflow (To Do / In Progress / Done) has no Resolved, Closed or In Review, so the seed used
  the nearest status: SHIP-3, SHIP-9 and SHIP-17 are In Progress (SHIP-17 still flagged); SHIP-5, 10, 15, 20 are Done.
- The app's own ForgeJiraClient + readiness(), run read-only over REST: 2.4 = 20 issues, 16 done, blocker
  SHIP-14, flagged SHIP-17, open SHIP-3 and SHIP-9, not ready; 2.5 = 20 To Do.
- Release Steward in Rovo, "Is SHIP 2.4 ready to release?": the same counts and issues, "not ready"
  (`P1-rovo-ship-2.4-readiness.jpg`).
