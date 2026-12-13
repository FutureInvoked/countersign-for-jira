# S5: Countersign skill in Rovo Studio (2026-11-10, staging 2.15.0)

Signed in as the second user: Ask Rovo → agent picker → Create agent → Start from blank (Studio creates a draft
"Untitled Agent") → Skills → **Add skills** → left column **Connected apps → Countersign for Jira** →
**/countersign-proposals-stg** ("-stg" because this is the staging install; production has no suffix).
It is not on the default "By Atlassian" tab, which is why a first look found nothing.

- Adding the skill also added all six Countersign tools (its declared dependencies): Get proposal status, Get
  release readiness, Propose comment, +3 (`S5-studio-skill-listed.jpg`).
- Test chat on the draft: "Is SHIP 2.4 ready to release?" → "No ... 18 out of 20 issues are done ... 1 open
  blocker SHIP-14 ... 1 flagged issue SHIP-17" (`S5-studio-agent-readiness.jpg`). Correct after CS-8.
- The draft agent was left unpublished on the dev site (owner may delete it: Studio → All agents).

Correction: an earlier note the same evening said Studio-built agents can't use a Forge app's skill (based on
the rovo-skill docs page, which only describes agents declared in the app). That was wrong; this check shows
they can.

**Update 2026-12-12 (staging 2.23.0, after adding `app.rovo` with tag `csign`):** Studio → Skills → Browse skills →
Connected apps → Countersign for Jira lists one skill, **/csign-countersign-proposals-stg**, with the same
description. Added to an existing empty draft ('Untitled Agent', unpublished): the picker said "1 skill selected, includes 6 tools"; the
agent's Tools then listed Get proposal status, Get release readiness, Propose comment, Propose field change,
Propose release and Propose status change (each with "(staging)"). Test chat, "Is SHIP 2.4 ready to release?":
not ready, 19 of 20 done, SHIP-17 flagged and In Progress (matches the Release Steward's answer that day).
The draft keeps the skill; nothing was published.
