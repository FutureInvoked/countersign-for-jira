# Review fixes on the dev site (staging 2.21.0, 2026-11-10)

`main` at `4475df0` (fixes from the adversarial review, `REVIEW-ADVERSARIAL-2026-11-10.md` in the planning folder)
deployed to staging as **2.21.0** after `npm test` (419 passed), typecheck and `forge lint` (no issues).

```
$ forge deploy -e staging --non-interactive
✔ Deployed … The version of your app [2.21.0] … is eligible for the Runs on Atlassian program.
$ forge eligibility -e staging
ℹ The version of your app [2.21.0] that's deployed to [staging] is eligible for the Runs on Atlassian program.
$ forge install list   → staging, dev site, Jira, Up-to-date (no scope change)
```

| Check | Result |
|---|---|
| UI | New header wording shown ("Status changes, field edits and releases run only after another person approves…; comments are logged") |
| Queue for a user who can browse SHIP and PLAT | Loads; proposals of both projects listed (project-visibility filter, F-04) |
| Ledger → Verify before the run | Ledger intact, 38 entries |
| Rovo proposal end to end (F-10: agent id now cut to 64 characters) | Release Steward, "Propose moving PLAT-2 to Done", Rovo review card confirmed → **CS-12**, pending, 1 approval needed; Queue: "0 of 1 approval · Rovo agent"; ledger 39 |
| Housekeeping on the new SQL (`SUBSTR(body, …)` in `history()`) | 21:13, 21:18 UTC: `housekeeping expired=0 requeued=0 head=38/39`, no errors |
| Approve and execute on Forge SQL (op claims, run lease, rate cap re-check before the run) | The teammate approved CS-12; the owner approved CS-10 and CS-11 (requested by the teammate's account) at the same time. Log: `21:20:38 execute CS-12 → executed`, `21:20:39 execute CS-10 → executed`, `21:20:43 execute CS-11 → executed` |
| Read back from Jira (REST, read-only) | PLAT-2 Done, property `CS-12`; SHIP-14 In Progress → Done by "Countersign for Jira (app)", property `CS-10`; SHIP-17 priority Medium → High by the app, property `CS-11`. Requester and approver in each property are the two different accounts |
| Ledger → Verify after the run | **Ledger intact, 48 entries** = 39 + 3 × (approved, queued, executed): no duplicate run, no extra entry |
| Queue as a user with no access to the project | **Not run**: both accounts on the dev site can browse every project; needs a third account. Covered offline by `test/app/access.test.ts` |

Not exercised on the site: a second queue delivery during a run, a run that dies (lease takeover), the kill switch
mid-run, and two approvers at the same moment. These are covered offline by `test/app/execution-ownership.test.ts`
and `test/app/access.test.ts`.

Side effect on the demo data: SHIP-14 (the 2.4 blocker) is now Done and SHIP-17 has priority High. Reset both before
recording (SHIP-14 back to In Progress, SHIP-17 back to Medium), with the other reset steps in `submission/video-script.md`.

## Second round: fix review on staging 2.22.0 (2026-11-10)

An independent review of the fix code (e100362..4475df0) found six defects (R1-R6), each with a failing test; all
fixed in `eeab54d` and kept as `app/test/app/fix-review.test.ts` (434 tests). Deployed as **2.22.0** (Runs on
Atlassian eligible, install up-to-date). Read-only smoke check on the site:

| Check | Result |
|---|---|
| Queue (new SQL: `SELECT DISTINCT project_key`, `project_key IN (…)`) | Loads; CS-1 to CS-12 listed |
| Policy tab (now shows the enforced policy) | Unchanged values (v4, release 1 approver); cap label "Agent changes per person per hour (each channel)" |
| Ledger → Verify (anchor read first) | Ledger intact, 48 entries |
| Housekeeping on 2.22.0 | 21:33, 21:38 UTC `expired=0 requeued=0 head=48`, no errors |

Not exercised on the site (offline tests only): a decision losing a race (R1), the rate cap at run time (R2),
a dead-run takeover (R4). The rate-cap tie-break compares the start times of runs in different invocations, so a
clock difference between two invocations starting within the same moment could still let both run (plausible,
not reproduced).
