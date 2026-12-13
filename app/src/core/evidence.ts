/**
 * Release readiness evidence for a fix version (the get-release-readiness action, A-23).
 *
 * Each issue gets exactly one class (precedence: done > blocker > flagged > resolved_not_closed > open)
 * and a deterministic evidence id "ev-<KEY>-<8 hex>" derived from key + status + resolution + flags +
 * updated. If the issue changes, its id changes, so a proposal citing old evidence shows as
 * uncited (A-18). Suggestions are hints for the agent; nothing here acts.
 * Pure: no @forge imports.
 */
import type { JiraIssue } from "../adapters/ports";
import { canonical } from "./canonical";
import { sha256Hex } from "./hash";

export type ReadinessClass = "done" | "blocker" | "flagged" | "resolved_not_closed" | "open";

export interface EvidenceItem {
  id: string;
  issueKey: string;
  class: ReadinessClass;
  summary: string;
  status: string;
  resolution: string | null;
  priority: string;
  flagged: boolean;
  blockedBy: string[];
  updated: string;
  suggestion: string | null;
}

export interface Readiness {
  version: string;
  ready: boolean;
  /** true when the search stopped early: counts cover only the issues checked, and it is never "ready". */
  truncated: boolean;
  counts: { total: number } & Record<ReadinessClass, number>;
  items: EvidenceItem[];
  evidenceIds: string[];
  summary: string;
}

const BLOCKER_PRIORITIES = new Set(["Highest", "Blocker"]);
/** Statuses that mean "work finished, waiting to be closed" on common workflows (default Jira has no Resolved). */
export const AWAITING_CLOSE = new Set(["resolved", "in review", "ready for release", "qa", "verified"]);
const MAX_SUMMARY = 200;

export function classify(i: JiraIssue): ReadinessClass {
  if (i.status.category === "done") return "done";
  if (BLOCKER_PRIORITIES.has(i.priority) || i.blockedBy.length > 0) return "blocker";
  if (i.flagged) return "flagged";
  if (AWAITING_CLOSE.has(i.status.name.toLowerCase()) || i.resolution) return "resolved_not_closed";
  return "open";
}

export function evidenceId(i: JiraIssue): string {
  const digest = sha256Hex(
    canonical({ key: i.key, status: i.status.name, resolution: i.resolution, priority: i.priority, flagged: i.flagged, blockedBy: [...i.blockedBy].sort(), fixVersions: [...i.fixVersions].sort(), updated: i.updated }),
  );
  return `ev-${i.key}-${digest.slice(0, 8)}`;
}

const SUGGESTION: Record<ReadinessClass, string | null> = {
  done: null,
  resolved_not_closed: "Resolved but not closed: propose a transition to Done if verified.",
  blocker: "Open blocker: resolve it, or propose moving it to the next version with a comment.",
  flagged: "Flagged: check the flag reason before releasing.",
  open: "Still open: finish it or propose moving it to the next version.",
};

const clip = (s: string) => (s.length > MAX_SUMMARY ? `${s.slice(0, MAX_SUMMARY)}…` : s);
const keyList = (keys: string[]) => (keys.length ? ` (${keys.slice(0, 5).join(", ")}${keys.length > 5 ? `, +${keys.length - 5} more` : ""})` : "");

export function readiness(issues: JiraIssue[] & { truncated?: boolean }, versionName: string): Readiness {
  const truncated = issues.truncated === true;
  const items: EvidenceItem[] = [...issues]
    .sort((a, b) => a.projectKey.localeCompare(b.projectKey) || Number(a.key.split("-")[1]) - Number(b.key.split("-")[1]))
    .map((i) => {
      const cls = classify(i);
      return {
        id: evidenceId(i),
        issueKey: i.key,
        class: cls,
        summary: clip(i.summary),
        status: i.status.name,
        resolution: i.resolution,
        priority: i.priority,
        flagged: i.flagged,
        blockedBy: i.blockedBy,
        updated: i.updated,
        suggestion: SUGGESTION[cls],
      };
    });
  const by = (c: ReadinessClass) => items.filter((i) => i.class === c);
  const counts = {
    total: items.length,
    done: by("done").length,
    resolved_not_closed: by("resolved_not_closed").length,
    blocker: by("blocker").length,
    flagged: by("flagged").length,
    open: by("open").length,
  };
  const ready = !truncated && counts.total > 0 && counts.done === counts.total;
  const keys = (c: ReadinessClass) => keyList(by(c).map((i) => i.issueKey));
  const summary = counts.total === 0
    ? `${versionName}: no issues in this version. Not ready.`
    : `${versionName}: ${counts.total} issues: ${counts.done} done, ${counts.resolved_not_closed} resolved but not closed${keys("resolved_not_closed")}, ` +
      `${counts.blocker} open blocker${counts.blocker === 1 ? "" : "s"}${keys("blocker")}, ${counts.flagged} flagged${keys("flagged")}, ` +
      `${counts.open} other open${keys("open")}. ${ready ? "Ready." : "Not ready."}` +
      (truncated ? ` Only the first ${counts.total} issues were checked; the version has more, so this is not a full check.` : "");
  return { version: versionName, ready, truncated, counts, items, evidenceIds: items.map((i) => i.id), summary };
}
