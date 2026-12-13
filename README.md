# Countersign for Jira

**Let AI agents act in Jira, with a second person's countersignature on status changes, field edits and releases.**

> **Status (2026-11-10):** built, 440 offline tests, and run end to end on a Jira Cloud developer site
> (staging install). Runs on Atlassian eligible: confirmed with `forge eligibility` on staging 2.9.0; to be
> re-run on the final version before submission. What was checked on the site, with screenshots, is listed
> under [Checked on a real site](#checked-on-a-real-site). The production install link comes in December.

Rovo agents, and external agents such as Claude Code connected over MCP, can now change Jira. Countersign
puts a gate in front of those changes:

1. **The agent proposes.** It calls a Countersign tool, for example "move SHIP-3 and SHIP-9 to Done". It never writes to
   Jira itself.
2. **Policy checks.** Countersign builds the exact Jira calls, snapshots the issues as they are now, and
   checks the site's policy (who may change what, how many issues at once, freeze windows, rate limits).
3. **A person countersigns.** Someone *other than the requester* reviews the before → after diff, the
   agent's reason and its cited evidence, then approves **that exact change**. By default releases need two approvers; admins can set one.
   Comments are logged and, by default, need no approval (admins can require it).
4. **Countersign executes.** It runs the change only if the payload still matches the approval and what the
   change depends on is unchanged: the status for a status change, the field for a field edit, the version
   still unreleased for a release. It also marks each issue with who proposed and who approved.
5. **Everything is in a hash-chained ledger**, and anyone can verify the ledger, in the app or offline.

## Why

- **What's there today.** In Rovo chat, the same person who asked confirms the agent's write, in chat.
  Agents triggered by Jira Automation never call write actions. Some Marketplace apps put a human approval
  in front of agent writes.
- **What Countersign combines.** The approver must be a different person from the requester. The approval
  is bound to a hash of the exact calls. Execution re-checks the issue fields the change depends on. Every
  step is in a hash-chained ledger. Rovo agents and external MCP clients go through the same gate. I found
  no Marketplace app that documents all of these together (checked 10 November 2026).
- **Where it hurts.** Release day is where an unreviewed bulk transition does the most damage.

## What's in the app (Forge, Runs on Atlassian eligible: no external calls)

| Piece | Module |
|---|---|
| Release Steward demo agent | `rovo:agent` |
| `countersign-proposals` skill: the Release Steward uses it. Agents built in Rovo Studio could add it (Skills → Connected apps) on the developer site on 10 Nov 2026; Forge's docs describe skills for Forge agents only | `rovo:skill` |
| 2 read actions + 4 propose actions | `action` (GET / CREATE) |
| The same 6 tools for external agents | `rovo:mcp` |
| Queue, Ledger and Policy tabs | `jira:globalPage` (Apps → Countersign) |
| Proposals for this issue, with approve/reject | `jira:issuePanel` |
| Kill switch + versioned policy editor | `jira:adminPage` |
| Proposals, approvals, ledger, policy versions | Forge SQL + KVS |
| Execution queue, schema migrations, 5-minute housekeeping (expiry, stuck-queue watchdog) | `consumer`, `trigger`, `scheduledTrigger` |

Scopes: `read:jira-work`, `write:jira-work`, `manage:jira-project` (only to release versions),
`read:jira-user`, `storage:app`.

## Safety design

These rules are enforced in code and covered by tests; ACCEPTANCE IDs are in brackets.

- **Proposing never writes to Jira** [A-20]. The requester comes from the invocation context, never from
  tool inputs [A-19]. The agent label ("Rovo agent" or "MCP client") is attribution only: it comes from
  Rovo's payload, and Forge documents no agent id field.
- **Permission checks.** The requester must hold the Jira permission for the operation (for example
  Transition issues, or Administer Projects for a release), and so must every approver. Each is checked
  as that user [A-21]. See the limits below for what this doesn't cover.
- **Separation of duties.** The requester can never approve or reject their own proposal, and one person
  makes one decision [A-08]. Each operation's tier comes from policy:
  - comments run without approval but are logged;
  - status and field changes need one approver;
  - releases need two by default (an admin can lower it to one, never to zero) [A-03].
- **The approval is bound to the payload.** Each approval records the hash of the exact calls. If the
  calls change, the approvals stop counting and nothing runs [A-09].
- **Drift check.** Before each write Countersign re-reads what that write depends on: the status for a
  status change, that field for a field edit, that the issue still exists for a comment, and that the
  version is still unreleased for a release. If it changed since the proposal, that write is skipped as
  *stale* [A-13]. An edit to anything else does not make a proposal stale.
- **Execution:**
  - One run owns a proposal at a time; a second delivery of the same event is skipped. A run that dies
    is taken over after its 16-minute lease, by the 5-minute housekeeper: about 16-21 minutes.
  - Each write is claimed before it is sent, so a re-run never writes twice [A-14]. After an interrupted
    run, Countersign reads Jira back: a change already there is recorded and not sent again. A comment
    whose outcome can't be known is not sent again; the proposal fails and says so.
  - A pause mid-run records what was already written in the ledger and puts the rest back in the queue;
    it runs after the switch is turned off.
  - Failures are recorded per call, with no silent retries.
  - **A 2xx is not proof.** After each write Countersign reads the target back and records a receipt:
    *verified*, *false success* (Jira said yes, but the issue doesn't hold the approved value, e.g. a
    workflow rule or automation changed it) or *unverifiable* (never counted as verified). A false success
    gets its own ledger entry, a warning in the agent's status answer and on the proposal page [A-49].
  - The attribution property write after each change is checked too; a failure is recorded, not dropped [A-50].
  - It writes only the five call shapes Countersign plans, and every path is rebuilt with Forge's `route` [A-12].
- **Limits:** caps, scope, protected fields, a status allowlist, freeze windows, a rate cap per requester and channel
  (an approved change over it waits in the queue), duplicate-intent blocking, and expiry [A-04 to A-07, A-10].
- **Kill switch.** It stops new proposals and every queued execution at once, and a running one before its
  next write [A-11, A-39].
- **Ledger:**
  - It is append-only and hash-chained [A-15, A-16]. The chain catches edits, deletions, reordering and
    insertions. Truncation is caught against the head kept outside the ledger table, or against a head
    hash you exported earlier.
  - Export it and run `npm run verify-ledger -- ledger.jsonl` anywhere [A-28, A-40].

## Honest limits

- **A Forge app can gate only the tools it provides.** Countersign doesn't intercept Atlassian's built-in
  agent actions or other apps' actions. Agents use Countersign's tools when they load the
  `countersign-proposals` skill or are pointed at Countersign's MCP server.
- **Automation-triggered Rovo agents can't call write actions,** so they can't propose either. They can read
  and report; proposals come from chat, MCP or the UI.
- **The ledger isn't tamper-proof.** Someone who can rewrite both the ledger table and the anchor can forge
  a chain that verifies. Keep exported head hashes: a forged chain won't match them.
- **Permission checks cover Jira permissions only.** Workflow conditions on a transition are not evaluated
  per user, and release readiness doesn't apply issue-level security per user: the app reads those as
  the app.
- **A read-back receipt is a snapshot.** It shows what Jira held a moment after the write. A rule that
  changes the issue minutes later is outside it, and a status change is checked by the status name only.
- **Two writes fall outside the hash:**
  - the attribution property `countersign` on each issue, written after an approved change succeeds;
  - Jira's own `updated` timestamp.
- **External MCP access is off by default on Atlassian sites.** An admin turns it on in Atlassian Administration →
  the site → Connected apps → Countersign for Jira → Tools → *Expose tools to MCP-compatible apps*.
- **MCP is checked on staging only.** Production tool names and behaviour are not checked yet. Atlassian
  lists `asUser()` calls over external MCP as a known issue; they worked on staging on 10 November and will
  be re-checked on the production install.
- **Approved changes don't always run instantly.** Forge delivers queue events late now and then (we saw
  ~10-12 minutes on the dev site). A watchdog re-queues anything still waiting after 5 minutes, so an
  approved change normally runs within seconds and at worst within about 5-15 minutes. A duplicate delivery
  is skipped, never run twice.
- **At most 25 issues per proposal** (comments: 1), set by the policy. Proposing runs inside a Rovo action
  (55 s limit), so Countersign reads Jira 5 calls at a time and refuses over-cap requests before reading
  anything. Real per-call latency on a large site is not measured yet.
- **Readiness reads up to 1,000 issues per version.** Beyond that the answer says it is incomplete rather
  than pretending to be whole.
- **Approvers are checked as themselves.** Someone without the Jira permission for a change can't approve
  it, and the requester can never approve their own proposal.

## Checked on a real site

On the developer site (staging install, 9-10 November 2026), each with notes and screenshots in `docs/evidence/`:

| What | Result | Evidence |
|---|---|---|
| Demo story | Release Steward reads SHIP 2.4 readiness, proposes SHIP-3 and SHIP-9 → Done; the requester can't approve; a second person approves; Countersign moves both issues and marks them; ledger verifies | `Q2-rehearsal.md` |
| Release | A release proposal for SHIP 2.5, approved by a project admin, released the version | `release-flow.md` |
| Kill switch | Paused from the admin page; the agent refused to propose; resumed | `A-39.md` |
| Ledger | Verify in the app; export, verify offline, and catch tampering and truncation | `A-40.md` |
| Issue panel | Proposals listed on the issue | `P6-issue-panel.md` |
| Rovo Studio | An agent built in Studio adds the Countersign skill and its six tools and answers readiness | `S5-studio.md` |
| MCP | Claude Code connected over Atlassian's MCP server: reads work; writes become proposals labelled "MCP client" | `P11-mcp.md` |
| Agents can't approve | Asked to approve, the agent refuses and points to the queue | `P10-agent-refuses-to-approve.jpg` |

**Found on the site and fixed** (each with a test):
- A new user's first approval said "no permission": Countersign hid Forge's "Allow access" request. Now it
  reaches the user, and every other error still fails closed.
- MCP proposals were labelled "Rovo agent": Forge sends the same context for both, so Countersign now reads
  the agent id that only Rovo calls carry.
- Proposing 25 issues made ~100 sequential Jira calls inside one action (55 s limit); now 5 at a time with no duplicate
  reads, and over-cap requests are refused before any call.
- Two proposals on the same issue went stale (now field-level drift checks), a 1,000-issue cut-off was silent
  (now flagged), and queue events sometimes arrived 10+ minutes late (now a watchdog re-queues them).

## Install (judges and testers)

Full steps, with what has been checked on a site so far: [`docs/judge-setup.md`](docs/judge-setup.md). In short:
1. Install from the installation link.
2. Make sure Rovo is on.
3. Add a second user.
4. Optionally seed the demo project with `npm run seed -- --apply`.

## Develop

```bash
cd app
npm ci
npm test                 # 440 tests, offline: fakes for Jira, SQL on sql.js
npm run typecheck
npm run check-manifest -- --strict
npm run seed             # dry run against your dev site (reads repo/.env)
```

The code is laid out as follows:
- `src/core`: pure logic (policy, hashing, proposals, plans, ledger, evidence).
- `src/adapters`: Jira and storage ports, with Forge and in-memory implementations.
- `src/app`: the service and the Forge-shaped handlers.
- `src/frontend`: the UI Kit screens and their tested view model.
- `agent/` and `skills/`: the Rovo prompt and the skill.

## What's new for Codegeist 2026

Everything. The app was written from 9 November 2026. It reuses ideas, not code, from the author's earlier
Python projects (a payment-matching approval gate with a hash-chained audit log).

## Licence

MIT © 2026 FutureInvoked
