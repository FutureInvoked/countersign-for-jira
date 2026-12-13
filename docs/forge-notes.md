# Forge notes for Countersign (source-driven)

Everything here was read on **2026-11-09** from developer.atlassian.com (pages fetched with curl, code blocks extracted as written). "Verify in Sx" means only the dev-site spike can settle it. Limits are summarised in the planning folder: `../../sources/forge-and-marketplace.md` and `../../RESEARCH.md` §2.

Base: `https://developer.atlassian.com/platform/forge/` = `F/`.

## Decisions taken from the docs (they change SPEC §3)

1. **Main page module: `jira:globalPage`, not `global:fullPage`.** The `global:fullPage` page is titled "Global full page (Preview)". `jira:globalPage` (F/manifest-reference/modules/jira-global-page/) carries no Preview label and suits a Jira-only app. If S1 finds that `jira:globalPage` lacks something we need, fall back to `global:fullPage`.
2. **Runtime `nodejs24.x`.** F/manifest-reference/ says: "`nodejs24.x`: (recommended)". `nodejs22.x` and `nodejs20.x` are also allowed.
3. **Execution identity:** the app writes `asApp()`. Every human check happens before that:
   - the `authorize()` API for issue permissions (edit, assign, comment) on the **current user**;
   - `GET /rest/api/3/mypermissions` as the user for TRANSITION_ISSUES and ADMINISTER_PROJECTS.

   Per F/apis-reference/fetch-api-product.requestjira/: "When using asApp, you can use the Authorize API to verify user permissions before making the request." `asUser(accountId)` (offline impersonation) is possible, but it needs extra impersonation scopes. Not used; revisit in S4 only if asApp can't release a version.
4. **Ledger appends without transactions.** Neither the Forge SQL API page (F/storage-reference/sql-api/) nor the schema page mentions transactions. Appends use a `seq BIGINT PRIMARY KEY`: read the head, then `INSERT` with `seq = head+1` and `prev_hash = head.hash`. On a duplicate-key error, re-read and retry, up to 5 times. Executions are additionally serialised per proposal with an async-event `concurrency` key.
5. **Version release needs project admin.** `PUT /rest/api/3/version/{id}` needs "*Administer Jira* … or *Administer Projects* … for the project", with scope `manage:jira-project` (Jira OpenAPI spec). So:
   - the `release_version` op requires both the requester and the approvers to hold ADMINISTER_PROJECTS;
   - S4 must check that the app user can do it as well;
   - if it can't, release_version becomes "approve, then the app shows a one-click link for the approver" (documented fallback).

## Manifest shapes (copied from the doc examples)

### action (F/manifest-reference/modules/rovo-action/)
```yaml
modules:
  action:
    - key: fetch-timesheet-by-date
      name: Fetch timesheet by date
      function: getTimesheetByDate
      actionVerb: GET            # GET | CREATE | UPDATE | DELETE | TRIGGER
      description: |
        Retrieve a user's timesheet based on a date
      inputs:
        timesheetDate:
          title: Timesheet Date
          type: string           # string | integer | number | boolean
          required: true
          description: "The date that the user wants a timesheet for"
  function:
    - key: getTimesheetByDate
      handler: index.getTimesheetByDate
```
- Handler signature: `export function logTime(payload, context)`. "The payload will include the inputs defined for the action. In certain contexts (e.g. viewing a Jira issue…) the payload will also include a context object". Example `payload.context.jira` = `{url, resourceType, issueKey, issueId, issueType, issueTypeId, projectKey, projectId}`.
- "The context contains the user's accountId." The generic function context type (F/function-reference/arguments/) is `{ installContext, principal?: { accountId }, license?, installation?, workspaceId? }`, so read **`context.principal.accountId`**. Verify the exact field in S3 and fail closed if it's missing.
- "Your app should never rely on values passed as inputs to perform critical checks like authorization."
- "Agents triggered by automation rules will not invoke actions with actionVerb CREATE, UPDATE, DELETE, and TRIGGER."
- Return value: "any string or JSON object, which the Agent will interpret".

### rovo:agent + rovo:skill (F/manifest-reference/modules/rovo-skill/)
```yaml
modules:
  rovo:skill:
    - key: jira-issue-analyst
      source:
        dir: skills/jira-issue-analyst      # folder holding SKILL.md (+ optional references/)
      dependencies:
        tools:
          - get-project-issues              # action keys from this app
  rovo:agent:
    - key: issue-analyst-agent
      name: Issue analyst                   # ≤ 30 chars
      description: An Agent that analyzes work in a Jira project
      prompt: Help users understand the status of work in their Jira projects.   # or resource:<key>;<path>
      skills:
        - jira-issue-analyst
      # optional: conversationStarters: [..], actions: [..], followUpPrompt
```
- The agent prompt can come from a resource: `prompt: resource:agent-resource;prompts/agent-prompt.txt`, with `resources: - key: agent-resource, path: <dir>`.
- SKILL.md frontmatter:
  - `name` matches the folder name, ≤ 64 chars;
  - `description` ≤ 1024 chars;
  - optional `allowed-tools` (action keys), `compatibility`, `metadata`, `license`.
- The body is recommended to stay ≤ 500 lines. No scripts. The agent picks a skill by its description (see `../../sources/forge-and-marketplace.md` A1).
```markdown
---
name: jira-issue-analyst
description: Retrieve and summarize Jira issues for a project or sprint when users need an issue analysis.
allowed-tools: get-project-issues
---
```

### rovo:mcp (F/manifest-reference/modules/rovo-mcp/), Preview
```yaml
modules:
  rovo:mcp:
    - key: timesheet-mcp
      name: "Timesheet MCP"       # ≤ 30 chars
      tools:
        - fetch-timesheet-by-date  # action keys; ≤ 50 tools; one rovo:mcp per app
        - update-timesheet
```
External clients use `https://mcp.atlassian.com/forge/<appId>`. This is off by default; an admin enables it per site (owner step).

### app.rovo metadata (F/manifest-reference/ "Rovo metadata"; changelog 27 Nov 2026; read 2026-12-12)
```yaml
app:
  rovo:
    tag: acme            # ≤ 8 chars; prefixed to skill names (<tag>-<skill>), so skill names ≤ 55 chars
    description: ...     # ≤ 100 chars
    keywords: [a, b]     # combined length ≤ 50 chars
```
Required for apps with `rovo:skill` or `rovo:mcp`. Forge enforces it from **5 Jan 2027**; the rovo-mcp page says
this blocks *future deployments* (it says nothing about apps already deployed). MCP tools "may" be grouped
under a discovery tool named from the tag and keywords, so production tool names can differ from staging.
**Checked 2026-12-12 with CLI 15.1.0:** `forge lint` without the field warns "The app.rovo field is now required ... before 5 Jan 2027"; with the field it reports "No issues found". The JSON schema bundled in the CLI (@forge/manifest 13.9.0 to 13.11.0-next.4) does not list `app.rovo` and a plain ajv run rejects it, but `forge lint` does not go by that file alone, so don't use it as the test.

### jira:globalPage, jira:issuePanel, jira:adminPage (UI Kit: `render: native`)
```yaml
modules:
  jira:globalPage:
    - key: countersign-home
      resource: main
      resolver:
        function: resolver
      render: native
      title: Countersign
  jira:issuePanel:
    - key: countersign-panel
      resource: panel
      resolver:
        function: resolver
      render: native
      title: Countersign
      icon: resource:icons;panel.svg    # issue panel needs an icon (doc example uses a URL; we use a resource to keep zero egress)
  jira:adminPage:
    - key: countersign-admin
      resource: admin
      resolver:
        function: resolver
      render: native
      title: Countersign policy
      # useAsConfig: true  -> becomes the app's "Configure" page (not shown in the sidebar)
  function:
    - key: resolver
      handler: index.handler
resources:
  - key: main
    path: src/frontend/home.tsx
```
- Admin `pages`/`sections` work **only with Custom UI**, so we keep one admin page with tabs inside UI Kit.
- `global:fullPage` (Preview) shape, for reference only: `key, resource, routePrefix, render: native, resolver, title, icon`.

### sql (F/manifest-reference/modules/sql/)
```yaml
modules:
  sql:
    - key: main
      engine: mysql
```
Migrations (F/storage-reference/sql-api-schema/) run from an async consumer triggered on install and upgrade:
```yaml
modules:
  consumer:
    - key: schema-migration-consumer
      queue: schema-migration-queue
      function: runMigration
  trigger:
    - key: app-installed-trigger
      function: enqueueMigration
      events:
        - avi:forge:installed:app
        - avi:forge:upgraded:app
  function:
    - key: runMigration
      handler: index.runMigration
      timeoutSeconds: 900
    - key: enqueueMigration
      handler: index.enqueueMigration
```
```ts
import { migrationRunner } from '@forge/sql';
const runner = migrationRunner
  .enqueue('v001_create_proposal', CREATE_PROPOSAL)   // DDL strings, CREATE TABLE IF NOT EXISTS ...
  .enqueue('v002_create_ledger', CREATE_LEDGER);
await runner.run();      // wrap in a retry loop (~60 s) per the docs
```
Queries (F/storage-reference/sql-api/):
```ts
import sql from '@forge/sql';
const r = await sql.prepare<Row>(`SELECT * FROM proposal WHERE id = ?`).bindParams(id).execute();
r.rows[0];
await sql.prepare<UpdateQueryResponse>(`INSERT INTO ledger VALUES (?, ?, ...)`).bindParams(...).execute();
// sql.executeRaw(query) also exists; prefer prepare + bindParams (no string building).
```
Limits: no foreign keys, one statement per call, SELECT 5 s, DML 10 s, rows ≤ 6 MiB, 1 GiB per production install.

### consumer + Queue (F/runtime-reference/async-events-api/, F/manifest-reference/modules/consumer/)
```yaml
modules:
  consumer:
    - key: execute-proposal-consumer
      queue: execute-proposal
      function: executeProposal
  function:
    - key: executeProposal
      handler: index.executeProposal
      timeoutSeconds: 900
```
```ts
import { Queue, AsyncEvent } from '@forge/events';
const queue = new Queue({ key: 'execute-proposal' });          // create once at module level
await queue.push({ body: { proposalId }, concurrency: { key: `proposal-${proposalId}`, limit: 1 } });
// PushEvent = { body: Record<string, unknown>; delayInSeconds?; concurrency?: {key, limit} } → { jobId }
export async function executeProposal(event: AsyncEvent, context: { installContext: string; principal?: { accountId: string } }) {
  const { proposalId } = event.body;   // event.retryContext set on retries
}
```
- Consumers do **not** use the Resolver class.
- The consumer context includes `principal.accountId` when there is a user, which is useful for logging who triggered the execution.
- Treat delivery as at-least-once and keep execution idempotent (A-14).

### trigger: product events (F/manifest-reference/modules/trigger/)
```yaml
modules:
  trigger:
    - key: issue-updated
      function: onIssueUpdated
      events:
        - avi:jira:updated:issue
      filter:
        ignoreSelf: true          # ignore our own app's writes
        onError: RECEIVE_AND_LOG
```

### scheduledTrigger (F/manifest-reference/modules/scheduled-trigger/)
```yaml
modules:
  scheduledTrigger:
    - key: housekeeping
      function: housekeeping
      interval: hour              # fiveMinute | hour | day | week
  function:
    - key: housekeeping
      handler: index.housekeeping
      timeoutSeconds: 300         # 1–900
```
There are no retries and a run may happen twice, so make it idempotent.

## Runtime APIs

### Resolver (F/runtime-reference/forge-resolver/)
```ts
import Resolver from '@forge/resolver';
const resolver = new Resolver();
resolver.define('approve', async ({ payload, context }) => { /* context.accountId */ });
export const handler = resolver.getDefinitions();
```
The resolver `Context` has `accountId?`, `accountType?`, `cloudId?`, `workspaceId?`, `localId`… so in resolvers the user is `context.accountId`. The frontend calls it with `invoke('approve', {...})` from `@forge/bridge`.

### requestJira (F/apis-reference/fetch-api-product.requestjira/)
```ts
import api, { route, authorize } from '@forge/api';
await api.asApp().requestJira(route`/rest/api/3/issue/${key}/transitions`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({ transition: { id } }) });
await api.asUser().requestJira(route`/rest/api/3/mypermissions?issueKey=${key}&permissions=TRANSITION_ISSUES`);
```
- Always build paths with the `route` tagged template. It encodes the parameters, which is the path-injection defence for A-12.
- `asUser()` uses the current user. If the user hasn't granted the app, the request goes out without auth, so treat 401/403 as "no permission" and fail closed.

### authorize (F/runtime-reference/authorize-api/)
```ts
const ok = await authorize().onJiraIssue(issueIds).canEdit();   // also canAssign, canAddComments, canMove, ...
const okP = await authorize().onJiraProject(projectIds).canEditIssues();
```
It checks the **current user** in context. There is no "canTransition", so use `mypermissions` with TRANSITION_ISSUES for transitions.

### KVS (F/storage-reference/kvs/)
```ts
import { kvs } from '@forge/kvs';
await kvs.set('killSwitch', { on: false, by, at });
await kvs.get('killSwitch');
```
Values ≤ 240 KiB.

### UI Kit (F/ui-kit/overview/)
```tsx
import React from 'react';
import ForgeReconciler, { Box, Text } from '@forge/react';
ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
```

## Jira REST v3 endpoints we use

Source: Atlassian's OpenAPI spec `https://dac-static.atlassian.com/cloud/jira/platform/swagger-v3.v3.json`, read 2026-11-09.

| Call | Current scope | Permission (doc) | Use |
|---|---|---|---|
| `GET /rest/api/3/issue/{key}` | read:jira-work | Browse projects | preconditions (`fields.updated`, `fields.status`) |
| `POST /rest/api/3/search/jql` | read:jira-work | Browse | readiness (`fixVersion = "2.4"`) |
| `GET /rest/api/3/project/{key}/versions` | read:jira-work | Browse Projects | resolve the version id |
| `GET /rest/api/3/issue/{key}/transitions` | read:jira-work | Browse | map a status name to a transition id |
| `POST /rest/api/3/issue/{key}/transitions` | write:jira-work | Browse + Transition | transition op |
| `PUT /rest/api/3/issue/{key}` | write:jira-work | Browse + Edit (or Assign) | edit_field op (assignee, priority, labels, fixVersions) |
| `POST /rest/api/3/issue/{key}/comment` | write:jira-work | Browse + Add comments | comment op + attribution comment |
| `PUT /rest/api/3/issue/{key}/properties/{prop}` | write:jira-work | Browse + Edit | attribution property `countersign` |
| `PUT /rest/api/3/version/{id}` (`{"released": true, "releaseDate": "YYYY-MM-DD"}`) | **manage:jira-project** | **Administer Jira or Administer Projects** | release_version op |
| `GET /rest/api/3/mypermissions?permissions=...&issueKey=` | read:jira-work | none | permission checks as the user |

Scopes to declare: `read:jira-work`, `write:jira-work`, `manage:jira-project`, `read:jira-user` (display names; verify in S1), `storage:app` (KVS; verify if `@forge/kvs` still needs it), plus whatever `forge lint` asks for with SQL/Rovo.

## Open questions for the spikes

- S1: does `forge lint` accept `jira:globalPage` + `rovo:agent` + `action` + `rovo:skill` + `rovo:mcp` + `sql` together? Is an icon needed for the issue panel?
- S3: is the requester in `context.principal.accountId` for actions? Does Rovo call CREATE-verb actions, and does it add its own confirm?
- S4: can `asApp` release a version (app user + project admin)? Comment or issue property for attribution? `mypermissions` as the user from an action context.
- S5: the skill shows in Studio; MCP tools listed.
