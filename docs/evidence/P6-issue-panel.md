# P6: issue panel on the site (2026-11-10, staging 2.15.0)

SHIP-3, signed in as the second user: issue view → app actions (the small icon under the title)
→ **Countersign**. The panel loads (the first load after adding it took >15 s; after a reload it was quick) and
lists CS-8 with a Done label: "CS-8: Move SHIP-3, SHIP-9 to Done" (`P6-issue-panel-ship-3.jpg`).

Rough edge: the status label stretches across the whole panel width (UI Kit Stack stretches children). Fix
queued: lay the label out inline.

Note: Jira's first-visit question ("What kind of work do you do?") had to be answered for this account first
(answered "Software development" at the owner's request).

Fixed 2026-11-10 (staging 2.19.0): each row is now an Inline (label + proposal on one line), `P6-issue-panel-inline-2.19.0.jpg`.
