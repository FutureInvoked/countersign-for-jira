/** Shared UI Kit pieces: queue table and proposal detail with the countersign buttons. */
import React, { useState } from "react";
import {
  Box, Button, ButtonGroup, Code, DynamicTable, Heading, Inline, Lozenge, SectionMessage, Stack, Text, Textfield,
} from "./ui";
import type { InputEvent, Option } from "./ui";
import { api } from "./api";
import {
  approvalProgress, attempt, channelLabel, decisionState, diffRows, evidenceNote, expiryText, opSummary, QUEUE_COLUMNS, queueRowView, readBackView, shortHash, statusLozenge, type QueueRow,
} from "./view-model";

/** A failed load: what went wrong, plus a way to try again. */
export const LoadError = ({ title, message, onRetry }: { title: string; message: string; onRetry?: () => void }) => (
  <SectionMessage appearance="error" title={title}>
    <Text>{message}</Text>
    {onRetry ? <Button onClick={onRetry}>Try again</Button> : null}
  </SectionMessage>
);

export const StatusLozenge = ({ status }: { status: QueueRow["status"] }) => {
  const l = statusLozenge(status);
  return <Lozenge appearance={l.appearance}>{l.text}</Lozenge>;
};

export function QueueTable({ rows, onOpen }: { rows: QueueRow[]; onOpen: (id: string) => void }) {
  return (
    <DynamicTable
      caption="Proposals"
      head={{ cells: [...QUEUE_COLUMNS] }}
      rows={rows.map((r) => {
        const v = queueRowView(r);
        return {
          key: r.id,
          cells: [
            { key: "id", content: <Text weight="medium">{v.id}</Text> },
            { key: "what", content: <Text>{v.change}</Text> },
            { key: "status", content: (
              <Stack space="space.050">
                <Lozenge appearance={v.status.appearance}>{v.status.text}</Lozenge>
                <Text size="small">{v.note}</Text>
              </Stack>
            ) },
            { key: "open", content: <Button appearance="subtle" onClick={() => onOpen(r.id)}>Review</Button> },
          ],
        };
      })}
      emptyView={<Text>No proposals yet. Ask the Release Steward in Rovo to prepare a release.</Text>}
    />
  );
}

export function ProposalDetail({ row, viewerAccountId, onDone }: { row: QueueRow; viewerAccountId?: string; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const d = decisionState(row, viewerAccountId);
  const decide = async (choice: "approve" | "reject") => {
    setBusy(true);
    setResult(null);
    const r = await attempt(() => (choice === "approve" ? api.approve(row.id, reason) : api.reject(row.id, reason)));
    setResult(r.ok ? r.value : { ok: false, message: r.message });
    setBusy(false);
    if (r.ok) onDone();
  };
  return (
    <Stack space="space.200">
      <Inline space="space.100" alignBlock="center">
        <Heading size="medium">{`${row.id}: ${opSummary(row)}`}</Heading>
        <StatusLozenge status={row.status} />
      </Inline>
      <Text>{`${channelLabel(row.channel)} · ${approvalProgress(row)} · ${expiryText(row, new Date())}`}</Text>
      <Box>
        <Heading size="small">What will change</Heading>
        <DynamicTable
          head={{ cells: [{ key: "i", content: "Issue" }, { key: "f", content: "Field" }, { key: "b", content: "Before" }, { key: "a", content: "After" }] }}
          rows={diffRows(row).map((x, n) => ({ key: `d${n}`, cells: [
            { key: "i", content: <Text>{x.issueKey}</Text> }, { key: "f", content: <Text>{x.field}</Text> },
            { key: "b", content: <Text>{x.before}</Text> }, { key: "a", content: <Text>{x.after}</Text> },
          ] }))}
        />
      </Box>
      <ReadBack row={row} />
      <Box>
        <Heading size="small">Why (the agent's words, not executed)</Heading>
        <Text>{row.reason || "No reason given."}</Text>
        <Text>{evidenceNote(row).text}</Text>
        {evidenceNote(row).warn ? <SectionMessage appearance="warning"><Text>{evidenceNote(row).warn}</Text></SectionMessage> : null}
      </Box>
      {row.policyViolations.length ? (
        <SectionMessage appearance="error" title="Blocked by policy">
          {row.policyViolations.map((v, n) => <Text key={`v${n}`}>{v.message}</Text>)}
        </SectionMessage>
      ) : null}
      <Text>Payload hash (your approval is bound to it): <Code>{shortHash(row.payloadHash)}</Code></Text>
      {d.reason ? <SectionMessage appearance="information"><Text>{d.reason}</Text></SectionMessage> : (
        <Stack space="space.100">
          <Textfield name="reason" placeholder="Note for the ledger (optional)" onChange={(e: InputEvent) => setReason(e.target.value)} />
          <ButtonGroup>
            <Button appearance="primary" isDisabled={busy || !d.canApprove} onClick={() => decide("approve")}>{busy ? "Working…" : "Approve exactly this"}</Button>
            <Button appearance="danger" isDisabled={busy || !d.canReject} onClick={() => decide("reject")}>Reject</Button>
          </ButtonGroup>
        </Stack>
      )}
      {result ? <SectionMessage appearance={result.ok ? "success" : "error"}><Text>{result.message}</Text></SectionMessage> : null}
    </Stack>
  );
}

/** A-49: what Jira held when Countersign read each write back. Hidden until something ran. */
export function ReadBack({ row }: { row: QueueRow }) {
  const v = readBackView(row);
  if (!v) return null;
  return (
    <Box>
      <Inline space="space.100" alignBlock="center">
        <Heading size="small">Checked in Jira after the write</Heading>
        <Lozenge appearance={v.lozenge.appearance}>{v.lozenge.text}</Lozenge>
      </Inline>
      {v.warn ? <SectionMessage appearance="error"><Text>{v.warn}</Text></SectionMessage> : null}
      <DynamicTable
        head={{ cells: [{ key: "t", content: "Target" }, { key: "f", content: "Field" }, { key: "e", content: "Approved" }, { key: "a", content: "Jira now" }, { key: "v", content: "" }] }}
        rows={v.rows.map((x, n) => ({ key: `r${n}`, cells: [
          { key: "t", content: <Text>{x.target}</Text> }, { key: "f", content: <Text>{x.field}</Text> },
          { key: "e", content: <Text>{x.expected}</Text> }, { key: "a", content: <Text>{x.actual || x.detail}</Text> },
          { key: "v", content: <Lozenge appearance={x.verdict.appearance}>{x.verdict.text}</Lozenge> },
        ] }))}
      />
    </Box>
  );
}
