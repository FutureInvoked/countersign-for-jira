/** jira:issuePanel "Countersign": proposals touching this issue, with inline countersign. */
import React, { useEffect, useState } from "react";
import { Button, Inline, Spinner, Stack, Text, useProductContext, ForgeReconciler } from "./ui";
import { api } from "./api";
import { LoadError, ProposalDetail, StatusLozenge } from "./components";
import { attempt, opSummary, panelEmptyText, type QueueRow } from "./view-model";

function Panel() {
  const ctx = useProductContext();
  const issueKey = (ctx?.extension as { issue?: { key?: string } } | undefined)?.issue?.key;
  const [rows, setRows] = useState<QueueRow[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = async () => {
    if (!issueKey) return;
    setError(null);
    const r = await attempt(() => api.queue({ issueKey }));
    if (r.ok) setRows(r.value);
    else setError(r.message);
  };
  useEffect(() => void load(), [issueKey]);
  if (!ctx) return <Spinner label="Loading" />;
  if (!issueKey) return <Text>{panelEmptyText(undefined)}</Text>;
  if (error) return <LoadError title="Couldn't load proposals" message={error} onRetry={() => void load()} />;
  if (!rows) return <Spinner label="Loading proposals" />;
  if (!rows.length) return <Text>{panelEmptyText(issueKey)}</Text>;
  const current = rows.find((r) => r.id === open);
  if (current) {
    return (
      <Stack space="space.100">
        <Button appearance="link" onClick={() => setOpen(null)}>← Back</Button>
        <ProposalDetail row={current} viewerAccountId={ctx?.accountId} onDone={load} />
      </Stack>
    );
  }
  return (
    <Stack space="space.100">
      {rows.length > 10 ? <Text>{`Showing the latest 10 of ${rows.length}. The Countersign page lists them all.`}</Text> : null}
      {rows.slice(0, 10).map((r) => (
        <Inline key={r.id} space="space.100" alignBlock="center">
          <StatusLozenge status={r.status} />
          <Button appearance="subtle" onClick={() => setOpen(r.id)}>{`${r.id}: ${opSummary(r)}`}</Button>
        </Inline>
      ))}
    </Stack>
  );
}

ForgeReconciler.render(<React.StrictMode><Panel /></React.StrictMode>);
