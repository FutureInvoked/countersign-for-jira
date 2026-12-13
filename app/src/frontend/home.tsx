/** jira:globalPage "Countersign": Queue, Ledger and Policy tabs. */
import React, { useEffect, useState } from "react";
import {
  Box, Button, DynamicTable, Heading, SectionMessage, Spinner, Stack, Tab, TabList, TabPanel, Tabs, Text, TextArea, useProductContext, ForgeReconciler } from "./ui";
import { api } from "./api";
import { LoadError, ProposalDetail, QueueTable } from "./components";
import { attempt, ledgerVerdict, policyRows, type QueueRow } from "./view-model";
import type { PolicyConfig } from "../core/policy";

function QueueTab({ viewer }: { viewer?: string }) {
  const [rows, setRows] = useState<QueueRow[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = async () => {
    const r = await attempt(() => api.queue());
    if (r.ok) {
      setRows(r.value);
      setError(null);
    } else setError(r.message);
  };
  useEffect(() => void load(), []);
  if (error && !rows) return <LoadError title="Couldn't load the queue" message={error} onRetry={() => { setError(null); void load(); }} />;
  if (!rows) return <Spinner label="Loading proposals" />;
  const current = rows.find((r) => r.id === open);
  return current ? (
    <Stack space="space.200">
      <Button appearance="link" onClick={() => setOpen(null)}>← All proposals</Button>
      <ProposalDetail row={current} viewerAccountId={viewer} onDone={load} />
    </Stack>
  ) : (
    <Stack space="space.200">
      <Button onClick={() => void load()}>Refresh</Button>
      {error ? <LoadError title="Couldn't refresh the queue" message={error} /> : null}
      <QueueTable rows={rows} onOpen={setOpen} />
    </Stack>
  );
}

function LedgerTab() {
  const [v, setV] = useState<ReturnType<typeof ledgerVerdict> | null>(null);
  const [exported, setExported] = useState<string | null>(null);
  const [jsonl, setJsonl] = useState<string>("");
  const [busy, setBusy] = useState<"verify" | "export" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const verify = async () => {
    setBusy("verify");
    setError(null);
    const r = await attempt(() => api.verifyLedger());
    if (r.ok) setV(ledgerVerdict(r.value));
    else setError(r.message);
    setBusy(null);
  };
  const exportNow = async () => {
    setBusy("export");
    setError(null);
    const res = await attempt(() => api.exportLedger());
    setBusy(null);
    if (!res.ok) return setError(res.message);
    const r = res.value;
    setExported(r.ok ? `${r.jsonl?.split("\n").filter(Boolean).length ?? 0} entries exported. Head ${r.head?.seq ?? 0}:${r.head?.hash ?? ""}. Copy the lines below into ledger.jsonl and run: npx tsx tools/verify-ledger.ts ledger.jsonl --head-seq ${r.head?.seq ?? 0} --head-hash ${r.head?.hash ?? ""}` : (r.message ?? "Export failed"));
    setJsonl(r.ok ? (r.jsonl ?? "") : "");
  };
  return (
    <Stack space="space.200">
      <Text>Every proposal, decision and execution is a hash-chained entry. Verify recomputes the whole chain and checks it against the anchor kept outside the ledger table.</Text>
      <Button appearance="primary" isDisabled={busy !== null} onClick={() => void verify()}>{busy === "verify" ? "Verifying…" : "Verify ledger"}</Button>
      {error ? <LoadError title="That didn't work" message={error} /> : null}
      {v ? <SectionMessage appearance={v.appearance} title={v.title}><Text>{v.body}</Text></SectionMessage> : null}
      <Button isDisabled={busy !== null} onClick={() => void exportNow()}>{busy === "export" ? "Exporting…" : "Export (admins)"}</Button>
      {exported ? <Text>{exported}</Text> : null}
      {jsonl ? <TextArea id="ledger-jsonl" value={jsonl} isReadOnly /> : null}
    </Stack>
  );
}

function PolicyTab() {
  const [p, setP] = useState<{ policy: PolicyConfig; killSwitch: { on: boolean } } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = async () => {
    setError(null);
    const r = await attempt(() => api.policy());
    if (r.ok) setP(r.value);
    else setError(r.message);
  };
  useEffect(() => void load(), []);
  if (error) return <LoadError title="Couldn't load the policy" message={error} onRetry={() => void load()} />;
  if (!p) return <Spinner label="Loading policy" />;
  return (
    <Stack space="space.200">
      {p.killSwitch.on ? <SectionMessage appearance="warning" title="Paused"><Text>An admin paused Countersign: no new proposals and no executions.</Text></SectionMessage> : null}
      <DynamicTable
        head={{ cells: [{ key: "k", content: "Rule" }, { key: "v", content: "Setting" }] }}
        rows={policyRows(p.policy).map((r) => ({ key: r.label, cells: [{ key: "k", content: <Text>{r.label}</Text> }, { key: "v", content: <Text>{r.value}</Text> }] }))}
      />
      <Text>Jira admins change these under Apps → Countersign policy.</Text>
    </Stack>
  );
}

function App() {
  const ctx = useProductContext();
  return (
    <Box padding="space.200">
      <Heading size="large">Countersign</Heading>
      <Text>AI agents propose. People countersign. Status changes, field edits and releases run only after another person approves the exact change; comments are logged.</Text>
      <Tabs id="countersign-tabs">
        <TabList>
          <Tab>Queue</Tab>
          <Tab>Ledger</Tab>
          <Tab>Policy</Tab>
        </TabList>
        <TabPanel><QueueTab viewer={ctx?.accountId} /></TabPanel>
        <TabPanel><LedgerTab /></TabPanel>
        <TabPanel><PolicyTab /></TabPanel>
      </Tabs>
    </Box>
  );
}

ForgeReconciler.render(<React.StrictMode><App /></React.StrictMode>);
