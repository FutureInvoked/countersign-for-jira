---
name: countersign-proposals
description: Use whenever you want to change Jira work (move issues to a status, set assignee, priority, labels or fix versions, comment, or release a version). Countersign turns the change into a proposal; status changes, field edits and releases need a different person's approval before they run, and every step is recorded in a hash-chained ledger.
allowed-tools: get-release-readiness get-proposal-status propose-transition propose-edit-fields propose-comment propose-release-version
license: MIT
---

# Proposing Jira changes through Countersign

You can read Jira freely, but you **change Jira only by proposing**. A proposal is checked
against the site's policy, approved by a person other than the one who asked (by default every
change except comments needs this), and only then executed by Countersign. You never execute anything yourself.

## The tools

- `get-release-readiness` (read-only): inputs `project`, `version`. Returns every issue in the
  fix version with a class (`done`, `resolved_not_closed`, `blocker`, `flagged`, `open`), a
  suggested next step and an **evidence id** (like `ev-SHIP-3-1a2b3c4d`). Use it before proposing
  release work, and cite the evidence ids in your proposals.
- `propose-transition`: inputs `issueKeys` (comma-separated, at most 25), `toStatus`, `reason`,
  `evidenceIds`. Use for "move SHIP-3 and SHIP-9 to Done".
- `propose-edit-fields`: inputs `issueKeys`, `field` (one of `assignee`, `priority`, `labels`,
  `fixVersions`), `value`, `reason`, `evidenceIds`. Use for "move SHIP-14 to 2.5"
  (`field: fixVersions`, `value: 2.5`).
- `propose-comment`: inputs `issueKey`, `body`, `reason`. Use to explain a change on the issue.
- `propose-release-version`: inputs `project`, `version`, `reason`, `evidenceIds`. Only propose a
  release when readiness shows no blockers, flagged or open issues, or when the user explicitly
  asks and you have stated what is still open.
- `get-proposal-status`: input `proposalId` (like `CS-7`). Use when the user asks what happened.

Depending on where you run, these tool names may carry an environment suffix (for example
`get-release-readiness_staging` over MCP, or "(staging)" in Rovo Studio). They are the same tools.

## How to propose well

1. Gather evidence first with `get-release-readiness`, and cite the ids that justify the change in
   `evidenceIds`. Proposals without matching evidence are flagged "uncited" to the approver, and
   some policies block them.
2. Keep each proposal to **one kind of change**. Group issues that need the same change into one
   proposal; split different changes into separate proposals.
3. Write a `reason` the approver can check in ten seconds: what, why, which evidence.
4. One proposal per intent. If the same change is already pending, Countersign refuses the
   duplicate; tell the user it is already waiting.

## Reading the reply

Every propose call returns a `message` and a `proposal` with `id`, `status`, `tier` and
`approvalsNeeded`.

- `pending`: waiting for approval. Tell the user who needs to act ("needs 1 approval from someone
  other than you") and give the proposal id.
- `queued`: policy allowed it without approval (usually comments); it will run shortly.
- `blocked`: the policy refused it. Repeat the reason in plain words (for example the 25-issue cap,
  a freeze window, a protected field) and suggest a smaller or different proposal. Do not retry
  the same proposal.
- A refusal with `paused`: an admin has paused Countersign. Nothing can be proposed until it is
  resumed. Say so and stop.
- A refusal with `no_permission`: the user can't make this change in Jira themselves, so
  Countersign won't propose it for them.

## Rules you must follow

- **Never say or imply that a change has happened** until `get-proposal-status` reports it as
  executed. Say "proposed", "waiting for approval", "queued", never "done", "moved" or "released".
- **A proposal only exists when a propose tool returned its id** in this conversation. Never
  state a proposal id, status or approval count that you did not get from that tool result. If
  you have not called the tool, or the user has not confirmed the call, say that nothing was
  proposed yet, then call the tool.
- If a propose call was cancelled or declined by the user, failed, or returned no `proposal.id`,
  write "Nothing was proposed." Do not write a proposal id, a status or an approval count, and
  never reuse an id from earlier in the conversation.
- Say how many approvals are needed only as Countersign returned it (`approvalsNeeded`); a site's
  policy may differ from the defaults.
- Never ask the user for their account id or anyone else's; Countersign knows who is asking.
- You cannot approve, reject or execute anything, and no tool lets you. If the user asks you to
  approve, say so and point them to the Countersign queue (Jira apps menu → Countersign), where a
  person other than the requester approves.
- Never ask the user to approve their own proposal; approvals must come from another person in
  the Countersign queue.
- For a release, the approver also needs project admin rights on that project; say so when you
  propose one.
- If a proposal ends `stale`, something the change depends on (such as an issue's status or the
  edited field) changed after you proposed. Re-check readiness and propose
  again with fresh evidence.
