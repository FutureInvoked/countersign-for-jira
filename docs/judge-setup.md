# Countersign for Jira: setup for judges and testers

From the installation link to the full demo on a fresh Jira Cloud site, in about 20 minutes.

> **Status of this guide (2026-12-15):** every step marked *(checked)* was done on the developer's own site.
> On 15 December 2026 step 1 was also done on a brand-new free Jira site: the installation link installed
> production 2.1.0 (about a minute), and Queue, Policy and Ledger loaded on the first try. That new site had
> **no Rovo** (no Ask Rovo button; the chat address led to the Rovo product page), so the Rovo, Studio and MCP
> steps were not followed there. Steps marked *(not yet checked)* come from Atlassian's documentation and may
> need small corrections.

What you need:

- A Jira Cloud site where you are a site admin, with **Rovo** available (it was on by default on the
  developer site; which plans include Rovo is unverified here, so check your site).
- **Two people** (two Atlassian accounts) on that site. Countersign's whole point is that the person who asks
  for a change can't approve it. Two people are enough for status changes, field edits and comments.
- **Releases:** by default a release needs two approvers, neither of them the requester, and the requester and
  both approvers must be project admins: **three people**. With two people, a Jira admin sets **Release a
  version** to **1 approver** on the **Countersign policy** admin page (allowed; it can never be set to no
  approval). The two-approver release was exercised in automated tests; the one-approver release was run on
  the developer site.
- About 20 minutes.

## 1. Install

1. Open the installation link: https://developer.atlassian.com/console/install/cdfdd464-fe01-4dee-9084-e6fa40da2acd?signature=AYABeGmzj3wTh0E0IeswFtOAhWYAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB2TEW27OhtHFySUQdbkuOkAAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDJ4pC0dKuyVGGNgZjwIBEIA7sz4blCfROku4ovde2xy98qALaTYA9FAQ7f4Rm4%2FJyX1eFP5NjvbAAmV872pBQTb%2FGgIXylhSSAtvmh0AB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgF4UPn%2FGEPXqRCe99GKmfCZAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMe6GkP%2B0wqFyexS44AgEQgDu4piNvT0a4T5a2fbU3f72O8IQ6VEavdoC3KcL5Wqb%2FOSdkXWiGEIVcnklX4tTjbUDOK9JE8NwBCIYymQAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAdBllY7MtZsUX%2B3NMVsPsuwAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAz0vID1nEDsqvcYXekCARCAO5fVO8o7FLzrXOd%2FKe4im8VVvugph7ZwfEWozR%2BCxsk%2F32w41hs8mTM%2F3W2x6Jjf2%2Bnvj95Cqc66udfBAgAAAAAMAAAQAAAAAAAAAAAAAAAAAL2eiRxThwFKlZAH1odyZxf%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKjHNdBOE6Pi0InWGeAWYFN3HXYiyntKFAOhASpeX47%2FPHoNALalcnB%2FswC0eJpGywftj1deazERumBuxJ%2B0hNQ%2FdI%3D&product=jira.
2. Pick your site and choose **Get app** / **Install**. *(checked on staging)*
3. Jira asks you to allow these permissions. Countersign needs each one:

   | Scope | Why |
   |---|---|
   | `read:jira-work` | read issues, versions and transitions to check readiness and build proposals |
   | `write:jira-work` | make the approved change: transition, edit a field, comment, release a version |
   | `manage:jira-project` | release a version (only after the policy's approvals) |
   | `read:jira-user` | check the person asking and the person approving, as themselves |
   | `storage:app` | keep proposals, approvals, the policy and the ledger in the app's own storage |

   Countersign makes **no calls outside Atlassian** (it is eligible for Runs on Atlassian: no egress).
4. After install, Jira shows **Apps → Countersign** in the left sidebar under *Your apps*. Open it: you see
   three tabs, **Queue**, **Ledger** and **Policy**. *(checked)*
5. **First use, for each person:** the first time someone uses the app, Jira shows an **Allow access** prompt
   for Countersign. Accept it. The approver sees it on their first **Approve**; until it is accepted,
   Countersign can't check their Jira permissions as them, so it can't record the approval. *(the need for
   it was found on the developer site, `docs/evidence/Q2-rehearsal.md`; the prompt itself was not observed
   there)*

## 2. Second user

1. In **admin.atlassian.com**, invite a second person (a second email you control is fine) with access to
   Jira (the menu is under users; exact path not yet checked on a clean site). The developer's own site has a
   second user invited this way.
2. The second person accepts the invite and signs in once.
3. Give both people permission to make the demo changes in the demo project (see step 4): on a new
   team-managed or company-managed project with default settings, members can transition, edit, comment and
   assign. **Releasing a version needs project admin rights** for the requester and every approver, so make
   them project admins of the demo project if you want to try the release flow. *(one-approver release
   checked on the developer site; not yet checked on a clean site)*

Countersign checks every person **as themselves**: someone without the Jira permission for a change (for
example Transition issues, or Administer Projects for a release) can't propose or approve it.

## 3. Rovo and the Release Steward agent

1. Make sure Rovo is on for the site (**admin.atlassian.com → Products / Settings → Rovo** on sites where it
   can be switched off). *(it was on by default on the dev site; a new free Jira site created on 15 December 2026 did not have Rovo, and adding it was not tried)*
2. In Jira, click **Ask Rovo** in the top bar. In the chat panel, open the agent picker (the agent name at the
   top of the panel), search **Release Steward** and select it. *(checked)*
3. The agent can use these actions; Rovo shows them by name:
   - **Get release readiness** and **Get proposal status** (read only),
   - **Propose status change**, **Propose field change**, **Propose comment** and **Propose release** (they only
     create a proposal; status changes, field edits and releases wait for another person's approval;
     comments run without approval by default and are logged).
4. Before any *Propose …* action runs, Rovo shows its own **Please review** card. Choose **Confirm selected**.
   *(checked)*

Other agents can use the same rules: in Rovo, open the agent picker → **Create agent** → **Skills → Add skills**
→ under **Connected apps** pick **Countersign for Jira** → **csign-countersign-proposals** (the app tag `csign` is prefixed). Adding it also adds
Countersign's six tools. *(observed in Studio on the developer site on 2026-11-10: a new agent answered a
readiness question with them. Forge's docs describe skills for Forge agents only.)*

## 4. Seed the demo data (optional)

You don't need this: any project with a fix version and a few issues works (section 5). To get the exact
data used in the video
(project **SHIP**, versions **2.4** and **2.5**, 40 issues: in 2.4, 16 done, two finished stories still
In Progress (SHIP-3, SHIP-9), a flagged one (SHIP-17) and a blocker bug (SHIP-14); 2.5 is all To Do):

```bash
git clone https://github.com/FutureInvoked/countersign-for-jira.git countersign
cd countersign/app
npm ci
cat > ../.env <<'EOF'
JIRA_SITE=your-site.atlassian.net
JIRA_EMAIL=you@example.com
JIRA_API_TOKEN=paste-a-token-from-id.atlassian.com/manage-profile/security/api-tokens
EOF
npm run seed            # dry run: shows what it would create
npm run seed -- --apply # creates the project, versions and issues; safe to run twice
```

The token stays in `.env` (git-ignored) and is never printed. Jira records the seeded issues and their
status changes under the token owner's name, so they will look as if you made them. *(checked on the developer's site on
2026-11-10: 40 issues created.)* On Jira's default workflow (To Do / In Progress / Done) the seed can't set
"Resolved", "Closed" or "In Review", so it uses the nearest status and lists each fallback; the demo below
is written for that default.

## 5. Demo

Use any project with a fix version and two open issues in it. Below, `<PROJECT>` is its key, `<version>` the
fix version, and `<KEY-1>`, `<KEY-2>` the two issues. With the SHIP seed, these are SHIP, 2.4, SHIP-3 and
SHIP-9, and the answers match the numbers in brackets.

Do steps 1-4 as **person A** (the requester), steps 5-6 as **person B** (the approver).

1. **Readiness.** In Rovo with the Release Steward: *"Is <PROJECT> <version> ready to release?"* It answers
   with counts and evidence ids for every issue in the version, and says whether it is ready. (SHIP 2.4:
   20 issues, 16 done, 1 open blocker SHIP-14, 1 flagged SHIP-17, 2 other open SHIP-3 and SHIP-9; not
   ready.) *(checked in Rovo on the seeded SHIP project, 2026-11-10)*
2. **Propose.** *"Move <KEY-1> and <KEY-2> to Done."* Confirm Rovo's review card. The agent replies with
   a proposal id like **CS-7**, says it needs 1 approval from someone else, and that nothing has changed in
   Jira yet. *(checked)*
3. **Queue.** Open **Apps → Countersign → Queue**: CS-7 shows *Waiting for approval*, *0 of 1 approval*.
   **Review** shows exactly what will change (issue, field, before, after), the agent's reason, the evidence
   it cited and the payload hash the approval will be bound to. *(checked)*
4. **The requester can't approve.** As person A, the buttons are replaced by *"You asked for this change, so
   someone else must approve it."* *(checked)*
5. **Approve.** Sign in as person B, open CS-7, choose **Approve exactly this**. Accept Jira's **Allow
   access** prompt if it appears (first use). The proposal moves to *Queued*, then *Done*, usually within
   seconds. When Forge delivers its queue event late, it can sit in *Queued* for up to about 15 minutes; it
   is not stuck, and a watchdog re-sends it. Each changed issue gets a `countersign` property naming the
   requester and approver. *(checked for status changes, and for a one-approver release)*
6. **Ledger.** **Ledger → Verify ledger** recomputes the hash chain: *Ledger intact, N entries.*
   **Export (admins)** gives the JSONL and a command to verify it offline. *(checked, including an offline
   tamper test)*
7. **Kill switch (admins).** **Jira settings → Apps → Countersign policy → Pause everything.** Ask the agent
   to propose anything: it refuses and nothing changes. **Resume** turns it back on. *(checked)*
8. **Release (optional).** *"Propose releasing version <version> of project <PROJECT>."* See *What you need*
   for who must approve. *(one-approver release checked on the developer site; the default two-approver
   release is covered by automated tests only)*

The **Policy** tab shows the rules in force. The defaults: comments run without approval (and are logged),
status changes and field edits need 1 approver, releases need 2; at most 25 issues per proposal; proposals
expire after 24 hours. Jira admins change them on the **Countersign policy** admin page; each save is a new
policy version. Before an approved change runs, Countersign re-checks it against the current policy and the
stricter rule wins: a change the new policy blocks is refused, and a change that now needs more approvals
than it has is stopped as blocked (propose it again). Otherwise earlier approvals stand.

## 6. MCP (optional)

Countersign also offers its six tools over Atlassian's MCP server, so an external MCP client can propose
under the same rules. Atlassian sites have **external MCP access off by default**; a site admin turns it on.

1. **Admin:** Atlassian Administration → the site → **Connected apps** → **Countersign for Jira** → **Tools**
   → **Expose tools to MCP-compatible apps** → enable.
2. **Client:** add the MCP server `https://mcp.atlassian.com/forge/<app id>` (HTTP transport) in your MCP
   client, and complete Atlassian's OAuth consent in the client.
3. Ask the client for release readiness, then to propose a change. The change becomes a proposal in the same
   queue, labelled **MCP client**, and waits for a person to approve it.

*(checked on the developer site's staging install on 2026-11-10, where the tool names carried a `_staging`
suffix, e.g. `propose-transition_staging`.)* On the production install (checked 2026-12-13 on the developer's site) the six tools have no suffix, for example `propose-transition`, and a readiness read and a propose call over MCP both worked.
Atlassian lists `asUser()` calls over external MCP as a known issue
(https://developer.atlassian.com/platform/forge/read-jira-issues-with-a-rovo-mcp-tool/); Countersign's
permission checks use them. They worked on staging on 10 November and on the production install on 13 December 2026.

## 7. Known limits

- Countersign only gates **its own tools**. It doesn't intercept Atlassian's built-in agent actions or other
  apps.
- Rovo agents started by **Automation** can't call write actions, so they can't propose.
- An approved change normally runs within seconds; when Forge delivers its queue event late, a watchdog
  re-queues it after 5 minutes, so it can sit in *Queued* for up to about 15 minutes.
- At most **25 issues per proposal** (comments: 1). Bigger requests are refused before anything is read.
- **Readiness** reads up to 1,000 issues per version and says so when a version has more.
- Permission checks cover Jira permissions only. Workflow conditions on a transition are not evaluated per
  user, and readiness doesn't apply issue-level security per user: the app reads those as the app.
- The ledger chain catches edits, deletions, reordering and insertions; truncation is caught against the
  head kept outside the ledger table, or a head hash you exported earlier. Someone who can rewrite both the
  table and that head can forge a chain, so keep exported head hashes.

Problems or questions: open an issue on the repository.
