# Release flow on the site (2026-11-10, staging 2.15.0, site policy v4: release = 1 approver)

The owner chose one approver for releases instead of inviting a third user (policy v4 on the dev site; the
app's default stays 2 approvers).

| Step | Result | Evidence |
|---|---|---|
| Rights | The second user and the owner's main account in SHIP's Administrators role; Jira reports ADMINISTER_PROJECTS on SHIP for both. Before the owner added themselves, their account had ADMINISTER (Jira admin) but not ADMINISTER_PROJECTS, so it could not have approved. | |
| Propose | The second user → Release Steward: "Propose releasing version 2.5 of project SHIP." The agent ran readiness first (not ready: 20 open) and put that in its reason; Rovo confirm → CS-9 "Release SHIP 2.5", pending, 0 of 1 | `A-release-cs9-proposed.jpg` |
| Approve | Owner's main account approved CS-9 in the Countersign queue | |
| Execute | Log `execute CS-9 → executed` 19:39:41 UTC; Jira lists SHIP 2.5 as released | `A-release-cs9-done.jpg` |
| Ledger | Verify ledger: "Ledger intact, 36 entries" | `A-release-ledger-intact-36.jpg` |

Not covered here: the two-approver release (tested in code: policy-history and proposal tests) and the
freeze-window block on a real site.
