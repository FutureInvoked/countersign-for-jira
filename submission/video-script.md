# Countersign for Jira: demo video script (≤ 3:00)

> Re-timed 2026-11-10 to the demo that ran on the dev site (evidence in `docs/evidence/`). Record on the dev
> site with two accounts: **the requester** (owner's main account) and **a teammate** (the second account),
> both project admins on SHIP. Reset the demo data first (see capture notes). No third-party logos and no
> music without a licence. Claude Code appears only as an MCP client in a terminal. English narration,
> roughly 150 words a minute. No personal names in the narration.

| # | Time | On screen | Say |
|---|---|---|---|
| 1 | 0:00–0:12 | Jira with Rovo chat open beside the Countersign Queue tab | AI agents can change Jira now. With Countersign, status changes, field edits and releases need another person's signature first, and the signed change is exactly the one that runs. |
| 2 | 0:12–0:32 | The requester asks the Release Steward "Is SHIP 2.4 ready to release?" Reply: not ready; 16 done, blocker SHIP-14, flagged SHIP-17, open SHIP-3 and SHIP-9 | The Release Steward checks version 2.4 with Countersign's readiness tool. Not ready: one blocker, one flagged issue, and two finished stories still marked In Progress. Every issue gets an evidence id. |
| 3 | 0:32–0:52 | "Move SHIP-3 and SHIP-9 to Done." Rovo's review card, Confirm selected, then the reply: "needs 1 approval from someone other than the requester. Nothing has changed in Jira yet." | Asked to close the two stories, the agent doesn't change Jira. It proposes. Policy says this needs one approver, someone other than the person asking. Nothing has changed yet. |
| 4 | 0:52–1:05 | The requester opens the proposal in the Queue: the before and after table, the evidence ids, the payload hash, and "You asked for this change, so someone else must approve it." | The requester sees the diff, the evidence and the payload hash, but can't approve their own change. |
| 5 | 1:05–1:30 | The teammate's browser: Review, "Approve exactly this". The row turns Done; SHIP-3's history shows "Countersign for Jira (app)" In Progress → Done; the Countersign panel on SHIP-3 | A teammate approves exactly this change. The approval is bound to the payload hash. Countersign re-reads both issues, makes the change, and marks each issue with who asked and who approved. |
| 6 | 1:30–1:45 | A second proposal; the issue's status is changed by hand before approval; the Queue shows "Stale: issue changed" | If someone changes the issue's status after the proposal, the approved change no longer matches Jira, so it's skipped as stale and nothing is written. |
| 7 | 1:45–2:05 | Rovo Studio: Create agent, Skills, Connected apps, Countersign for Jira, the csign-countersign-proposals skill; the six Countersign tools appear; Test answers SHIP 2.4 readiness | Any agent you build in Rovo Studio can use the same gate: add the Countersign skill and it brings the six tools and the rules with it. |
| 8 | 2:05–2:25 | A plain terminal: an MCP client with the countersign MCP server proposes a change; the Queue gets a new row "MCP client", waiting for approval | External agents too. An external MCP client, Claude Code here, connected through Atlassian's MCP server, proposes a change. It lands in the same queue, labelled MCP client, under the same policy. |
| 9 | 2:25–2:45 | "Release SHIP 2.5" proposed and approved by a project admin; the Ledger tab: Verify ledger, "Ledger intact"; an exported line edited, and the offline verifier reports the break | Releases go through the same gate and need a project admin. Every step lands in a hash-chained ledger you can verify in the app, or export and check offline. |
| 10 | 2:45–3:00 | The admin page: Pause everything; the agent's next proposal is refused as paused; title card "Countersign for Jira: agents do the work, people sign." | One switch pauses every agent change at once. Countersign: agents do the work, people sign. |

## Shot list and capture notes

- **Reset the demo first.** After the 10 November runs, SHIP-3, SHIP-9 and SHIP-14 are Done, SHIP-17
  has priority High, SHIP 2.5 is released, and the queue holds CS-1 to CS-12. Either seed a fresh project
  (`npm run seed -- --apply` with a new key) or, in Jira, move SHIP-3, SHIP-9 and SHIP-14 back to In Progress,
  set SHIP-17 back to Medium and unrelease 2.5. The readiness numbers in shots 2
  and 3 must match the screen.
- Use 1440×900 browser captures at 100% zoom, with the cursor visible. Cut the waiting time between tool calls.
- **No third-party marks.** The rules bar third-party trademarks in the video. Collapse Jira's left sidebar
  before recording: it shows other vendors' app names and logos under "Recommended for your team". Keep
  third-party logos and product interfaces off screen. Show the MCP client as a plain terminal (no
  branded banner or logo). The narration names Claude Code once, in plain words, and nowhere else.
- Shot 5 needs two browser profiles side by side (requester and teammate). The teammate must have granted
  Countersign access once (Jira asks the first time).
- Shot 6: make the hand edit after the proposal and before approving; edit the field the proposal changes.
- Shot 7: Studio creates a draft agent when you click Create agent; delete it after recording if you like.
  Since staging 2.23.0 (app tag `csign`) Studio lists the skill as `/csign-countersign-proposals-stg` (seen
  2026-12-12 under Skills → Browse skills → Connected apps); production should drop the `-stg` (not yet checked).
- Shot 8: `claude mcp list` should show countersign Connected. The tools carry a `_staging` suffix on the dev
  site; production has none.
- Shot 9: the dev site's policy needs 1 approver for releases (policy v4); the app's default is 2. Say only
  what is on screen.
- Order the takes so the ledger in shot 9 already contains shots 2 to 8.
- On-screen text must match the narration word for word for numbers and issue keys (A-46).

## Owner review checklist (Mon 14 – Wed 16 Dec)

- [ ] Every claim in the "Say" column is visible on screen in that shot.
- [ ] Total time is at most 3:00 (the hard limit is 5:00).
- [ ] No third-party logos, no unlicensed music, no real customer data, no personal names.
- [ ] The voice-over is recorded by you, or you approve the synthetic-voice draft.
