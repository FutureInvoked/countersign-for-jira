/**
 * Read-only, per-request view of a JiraClient: each issue, transition list and version list is
 * fetched once. Used only while proposing (one action call). Execution never uses it: its drift
 * checks must read Jira fresh. send() is refused so a cached client can't write by mistake.
 */
import type { JiraClient } from "./ports";

export function cachedReads(jira: JiraClient): JiraClient {
  const memo = new Map<string, Promise<unknown>>();
  const once = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    if (!memo.has(key)) memo.set(key, load());
    return memo.get(key) as Promise<T>;
  };
  return {
    getIssue: (k) => once(`issue:${k}`, () => jira.getIssue(k)),
    getTransitions: (k) => once(`transitions:${k}`, () => jira.getTransitions(k)),
    listVersions: (p) => once(`versions:${p}`, () => jira.listVersions(p)),
    searchByFixVersion: (p, v) => jira.searchByFixVersion(p, v),
    getComment: (k, id) => jira.getComment(k, id),
    userPermissions: (a, s, p) => jira.userPermissions(a, s, p),
    send: async () => {
      throw new Error("cachedReads is read-only");
    },
  };
}
