/** jira:adminPage "Countersign policy": kill switch + policy editor (server re-checks admin rights). */
import React, { useEffect, useState } from "react";
import {
  Box, Button, Heading, Label, SectionMessage, Select, Spinner, Stack, Text, TextArea, Textfield, ForgeReconciler } from "./ui";
import type { InputEvent, Option } from "./ui";
import { api } from "./api";
import { attempt, CAP_LABEL, parsePolicyForm } from "./view-model";
import { LoadError } from "./components";
import type { PolicyConfig } from "../core/policy";

const TIER_OPTIONS = [
  { label: "Runs without approval (logged)", value: "auto" },
  { label: "1 approver", value: "one" },
  { label: "2 approvers", value: "two" },
  { label: "Not allowed", value: "blocked" },
];
const OPS: Array<[string, string]> = [["comment", "Comment"], ["transition", "Change status"], ["edit_field", "Edit a field"], ["release_version", "Release a version"]];

function Admin() {
  const [data, setData] = useState<{ policy: PolicyConfig; killSwitch: { on: boolean; byAccountId?: string; at?: string }; isAdmin: boolean } | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = async () => {
    setLoadError(null);
    const r = await attempt(() => api.policy());
    if (!r.ok) return setLoadError(r.message);
    const d = r.value;
    setData(d);
    setForm({
      ...Object.fromEntries(OPS.map(([op]) => [`tier_${op}`, d.policy.tiers[op as keyof PolicyConfig["tiers"]]])),
      maxIssuesPerProposal: String(d.policy.maxIssuesPerProposal),
      ttlHours: String(d.policy.ttlHours),
      maxExecutedPerAgentPerHour: String(d.policy.maxExecutedPerAgentPerHour),
      projectsInScope: d.policy.projectsInScope === "*" ? "*" : d.policy.projectsInScope.join(", "),
      freezeWindows: d.policy.freezeWindows.map((w) => `${w.label} | ${w.start} | ${w.end}`).join("\n"),
    });
  };
  useEffect(() => void load(), []);
  if (loadError) return <Box padding="space.200"><LoadError title="Couldn't load the policy" message={loadError} onRetry={() => void load()} /></Box>;
  if (!data) return <Spinner label="Loading policy" />;
  if (!data.isAdmin) return <SectionMessage appearance="warning"><Text>Only Jira admins can change the Countersign policy.</Text></SectionMessage>;
  const set = (k: string) => (v: string) => setForm((f) => ({ ...f, [k]: v }));
  const save = async () => {
    const { changes, errors } = parsePolicyForm(form);
    if (errors.length) return setMsg({ ok: false, text: errors.join(" ") });
    setBusy(true);
    const r = await attempt(() => api.savePolicy(changes));
    setBusy(false);
    if (!r.ok) return setMsg({ ok: false, text: r.message });
    setMsg({ ok: r.value.ok, text: r.value.message });
    if (r.value.ok) await load();
  };
  const toggle = async () => {
    setBusy(true);
    const r = await attempt(() => api.setKillSwitch(!data.killSwitch.on));
    setBusy(false);
    setMsg(r.ok ? { ok: r.value.ok, text: r.value.message } : { ok: false, text: r.message });
    await load();
  };
  return (
    <Box padding="space.200">
      <Stack space="space.300">
        <Heading size="large">Countersign policy</Heading>
        <SectionMessage appearance={data.killSwitch.on ? "warning" : "information"} title={data.killSwitch.on ? "Countersign is paused" : "Countersign is running"}>
          <Text>{data.killSwitch.on ? "No new proposals are accepted and queued changes won't run." : "Pausing stops all new proposals and every queued change at once. It is recorded in the ledger."}</Text>
          <Button appearance={data.killSwitch.on ? "primary" : "danger"} isDisabled={busy} onClick={() => void toggle()}>
            {data.killSwitch.on ? "Resume" : "Pause everything (kill switch)"}
          </Button>
        </SectionMessage>
        <Heading size="medium">{`Approvals (policy v${data.policy.version})`}</Heading>
        {OPS.map(([op, label]) => (
          <Stack key={op} space="space.050">
            <Label labelFor={`tier_${op}`}>{label}</Label>
            <Select
              id={`tier_${op}`}
              options={op === "release_version" ? TIER_OPTIONS.filter((o) => o.value !== "auto") : TIER_OPTIONS}
              value={TIER_OPTIONS.find((o) => o.value === form[`tier_${op}`])}
              onChange={(o: Option) => set(`tier_${op}`)(o.value)}
            />
          </Stack>
        ))}
        <Heading size="medium">Limits</Heading>
        <Label labelFor="maxIssuesPerProposal">Issues per proposal</Label>
        <Textfield id="maxIssuesPerProposal" value={form.maxIssuesPerProposal} onChange={(e: InputEvent) => set("maxIssuesPerProposal")(e.target.value)} />
        <Label labelFor="projectsInScope">Projects ("*" for all, or keys like SHIP, OPS)</Label>
        <Textfield id="projectsInScope" value={form.projectsInScope} onChange={(e: InputEvent) => set("projectsInScope")(e.target.value)} />
        <Label labelFor="ttlHours">Proposals expire after (hours)</Label>
        <Textfield id="ttlHours" value={form.ttlHours} onChange={(e: InputEvent) => set("ttlHours")(e.target.value)} />
        <Label labelFor="maxExecutedPerAgentPerHour">{CAP_LABEL}</Label>
        <Textfield id="maxExecutedPerAgentPerHour" value={form.maxExecutedPerAgentPerHour} onChange={(e: InputEvent) => set("maxExecutedPerAgentPerHour")(e.target.value)} />
        <Label labelFor="freezeWindows">Freeze windows (one per line: label | start | end, ISO with offset)</Label>
        <TextArea id="freezeWindows" value={form.freezeWindows} onChange={(e: InputEvent) => set("freezeWindows")(e.target.value)} />
        <Button appearance="primary" isDisabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save as a new policy version"}</Button>
        {msg ? <SectionMessage appearance={msg.ok ? "success" : "error"}><Text>{msg.text}</Text></SectionMessage> : null}
      </Stack>
    </Box>
  );
}

ForgeReconciler.render(<React.StrictMode><Admin /></React.StrictMode>);
