# Countersign for Jira: Devpost submission text

> Updated 2026-12-13: production 2.0.0 is deployed and shared; form links are at the end.
> Paste each section into the matching Devpost field.

**Tagline:** Let AI agents act in Jira, with a second person's countersignature on status changes, field edits and releases.

**Category:** Apps for Software Teams
**Bonus prizes entered:** Best Agents (Rovo), Best app with Atlassian MCP

## Inspiration

Agents can change Jira now, in Rovo chat and over MCP. The next question is: *who approved that?* Rovo
asks the same person to confirm, in chat. Some Marketplace apps add a human approval. I wanted one gate
where the approver is **a different person**, the approval is **bound to a hash of the exact calls**,
execution re-checks the fields the change depends on, every step is in a **hash-chained ledger**, and Rovo
agents and MCP clients share it. I found no Marketplace app that documents all of these together (checked
13 December 2026).

## What it does

Countersign gives agents write tools that **only propose**.

1. **Propose.** An agent asks for a change, for example "move SHIP-3 and SHIP-9 to Done" or "release 2.4".
   Countersign turns it into the exact Jira calls, snapshots the issues as they are now, and records which
   evidence the agent cited.
2. **Check policy.** Policy decides the tier per operation:
   - comments run without approval but are logged;
   - status and field changes need one approver;
   - releases need two by default (an admin can lower it to one, never to zero).

   Policy also caps the size of a change (25 issues), keeps agents to the projects in scope, protects
   fields, enforces freeze windows, rate-limits each requester and blocks duplicate requests.
3. **Countersign.** A different person reviews the before → after diff, the agent's reason and its
   evidence, then approves *that exact change*. The requester can never approve their own proposal.
4. **Execute.** Countersign runs the change only if the payload still matches the approval's hash and what
   it depends on is unchanged (the status, the edited field, the version still unreleased). Otherwise that
   write is skipped as *stale*. It reads each change back and marks the issue with who proposed and approved.
5. **Prove it.** Every step lands in a hash-chained ledger. Verify it in the app, or export it and verify it
   offline with a small script.

Admins get a **kill switch**. It stops every new proposal and every queued change at once.

## How I built it (the Forge requirement)

Countersign is a Forge app for Jira, built only on Forge and with no external calls (Runs on Atlassian
eligible). It declares the `app.rovo` metadata Atlassian requires from January 2027.

- **`rovo:agent`**: the *Release Steward*. It reads release readiness and proposes the changes that would
  make a version ready.
- **`rovo:skill`**: *countersign-proposals* (Studio lists it as `csign-countersign-proposals`). It teaches **any** agent
  (on the dev site, also one built in Rovo Studio) how to propose through Countersign: gather evidence, one change per proposal, and never claim a
  change happened until it ran.
- **6 `action` modules**: two read actions (release readiness with evidence IDs, proposal status) and four
  propose actions (transition, field edit, comment, release).
- **`rovo:mcp`**: the same six tools, so Claude Code or any other MCP client goes through the same gate.
- **UI Kit**:
  - `jira:globalPage`: Queue, Ledger and Policy tabs;
  - `jira:issuePanel`: proposals on each issue;
  - `jira:adminPage`: the kill switch and a versioned policy editor.
- **Forge SQL + KVS**: proposals, approvals, the ledger and policy versions. Database primary keys do the
  concurrency work: one decision per approver, one execution per step, one ledger sequence number.
- **Async events + scheduled trigger**: a queued executor (up to 900 s), schema migrations, and a 5-minute
  housekeeper (expiry, re-queueing late events, ledger anchoring).

**440 tests run without a Jira site** (the same storage contract runs on an in-memory store and on Forge SQL's
engine).

## Challenges I ran into

- **Agents in Automation can't call write actions.** So proposing happens in chat, over MCP or in the UI.
- **A Forge app can only gate the tools it provides itself.** It can't intercept Atlassian's built-in
  agent actions. The answer is the reusable skill and the MCP server, which put Countersign's tools in
  front of any agent.
- **Approving the *exact* change.** Approvals bind to a hash of the planned calls and the issue snapshots.
  Execution re-derives that hash, re-checks the policy (the stricter version wins) and re-reads every
  issue before writing.
- **No SQL transactions on Forge SQL.** The ledger and the approvals rely on primary keys and
  compare-and-set updates instead.
- **What only a real site showed:** a new user's first approval said "no permission" because Countersign hid
  Forge's *Allow access* request; MCP calls looked like Rovo calls (only Rovo's payload carries an agent id);
  queue events sometimes arrived 10 minutes late; the agent once reported a proposal it had never created.
  The first three are fixed and tested. For the last, the prompt and skill now forbid naming a proposal the
  tool did not return (checked once on site).

## Accomplishments that I'm proud of

- The requester can't approve their own change anywhere: not in the UI, not through the API, and not even
  through the database.
- The ledger chain catches edits, deletions, reordering and insertions; truncation is caught against the
  head kept outside the table or an exported head hash. It verifies offline.
- The whole story ran on a real Jira site, from proposals by Rovo, Rovo Studio and Claude Code to a release
  and the ledger check.

## What I learned

- Gating agents is mostly about **binding**. Bind the approval to the payload, the payload to the
  evidence, and the execution to the state of Jira at proposal time.
- Rovo skills are a clean way to make a safety rule reusable across agents I don't own.
- Test on a real site early: fakes show none of those problems.

## What's next for Countersign

- Confluence page edits and JSM request actions through the same gate.
- Approver groups and delegation.
- A Marketplace listing after judging.

## Built with

Atlassian Forge, Rovo agents, Rovo skills, Rovo MCP, UI Kit, Forge SQL, Forge KVS, Forge async events,
TypeScript, Vitest.

## Bonus prize write-ups

**Best Agents.**
- Countersign ships a `rovo:agent` (Release Steward), a reusable `rovo:skill` (`csign-countersign-proposals` in Studio) and
  six `action` modules.
- Agents built in Rovo Studio add the skill (Skills → Connected apps → Countersign) and get all six tools
  with it; on the dev site such an agent answered release readiness through Countersign.
- The skill is the point: it makes the second-person rule something any agent on the site follows.

**Best app with Atlassian MCP.**
- The `rovo:mcp` module exposes the same six tools to external MCP clients.
- On the dev site, Claude Code connected through Atlassian's MCP server (after the admin's *Expose tools* switch)
  and proposed a change: it became a proposal in the same queue, labelled "MCP client", and nothing changed
  until a person approved.
- External agents get the same policy, the same separation of duties and the same ledger as Rovo agents.

## Testing instructions (for the Devpost field)

See `docs/judge-setup.md`. In short (any project with a fix version and two open issues; the SHIP demo
data is optional):
1. Install from the installation link (below). Rovo must be on.
2. Add a second user. Each person accepts Jira's "Allow access" prompt for the app the first time they use
   it (the approver sees it on their first Approve).
3. Ask the Release Steward in Rovo chat "Is <PROJECT> <version> ready to release?", then "Move <KEY-1> and
   <KEY-2> to Done." Confirm Rovo's review card.
4. Approve as the second user under Apps → Countersign → Queue → Review. It usually runs within seconds;
   when Forge delivers its event late it can sit in Queued for up to about 15 minutes. It is not stuck.
5. A release needs two approvers by default, neither of them the requester, and the requester and both
   approvers must be project admins: three people. With two people, a Jira admin first sets "Release a
   version" to 1 approver on the Countersign policy admin page.

## Links for the form

- **Installation link:** https://developer.atlassian.com/console/install/cdfdd464-fe01-4dee-9084-e6fa40da2acd?signature=AYABeGmzj3wTh0E0IeswFtOAhWYAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucB2TEW27OhtHFySUQdbkuOkAAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDJ4pC0dKuyVGGNgZjwIBEIA7sz4blCfROku4ovde2xy98qALaTYA9FAQ7f4Rm4%2FJyX1eFP5NjvbAAmV872pBQTb%2FGgIXylhSSAtvmh0AB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgF4UPn%2FGEPXqRCe99GKmfCZAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMe6GkP%2B0wqFyexS44AgEQgDu4piNvT0a4T5a2fbU3f72O8IQ6VEavdoC3KcL5Wqb%2FOSdkXWiGEIVcnklX4tTjbUDOK9JE8NwBCIYymQAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAdBllY7MtZsUX%2B3NMVsPsuwAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAz0vID1nEDsqvcYXekCARCAO5fVO8o7FLzrXOd%2FKe4im8VVvugph7ZwfEWozR%2BCxsk%2F32w41hs8mTM%2F3W2x6Jjf2%2Bnvj95Cqc66udfBAgAAAAAMAAAQAAAAAAAAAAAAAAAAAL2eiRxThwFKlZAH1odyZxf%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKjHNdBOE6Pi0InWGeAWYFN3HXYiyntKFAOhASpeX47%2FPHoNALalcnB%2FswC0eJpGywftj1deazERumBuxJ%2B0hNQ%2FdI%3D&product=jira
- **Privacy policy:** https://futureinvoked.uk/countersign/privacy/
- **Video (YouTube, public):** https://youtu.be/IMfNFKgtsLc
- **Repository (public):** https://github.com/FutureInvoked/countersign-for-jira
- Production version 2.0.0, deployed 13 December 2026; eligible for Runs on Atlassian.
